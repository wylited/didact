"""didact python kernel — engine-side x-ray helper, installed once per engine.

`src/toolkit.ts` embeds this file verbatim; the session installs it into the
interpreter's main namespace and calls the `lw_*` functions below.  The
trace tables, the line hook, the post-line value snapshots, the call tree
and the failure story are all measured here, on the interpreter that runs
the block — never guessed from source.

The block is parsed once and compiled twice: whole, for the coverage table
(so a line number is CPython's, not ours), and one top-level statement at a
time, for execution and stepping.  A top-level expression statement is
compiled as an expression and evaluated, so its value is real.

The hook is `sys.monitoring` where the interpreter has it; `sys.settrace`
is the fallback, and both produce the same event stream.  `LINE` fires
*before* the line runs, so values are snapshotted one event later: on the
next `LINE` in the frame, and on `PY_RETURN` / `PY_YIELD`.  The module-level
snapshot lives under one persistent key, because each executed statement
gets its own synthetic `<module>` frame.

Everything crossing the boundary is a JSON string or a scalar.
"""

import ast
import json
import sys
import time
import traceback
import dis as _dis
import __future__ as _future

FILENAME = 'lesson.py'

# Budgets.  Module globals on purpose: a test (or the smoke run) may lower
# them, and the hot path reads the current value.
EXEC_LIMIT = 2_000_000
DATA_EVENTS = 2000
DATA_CHARS = 120_000

CO_VARARGS = 0x04
CO_VARKEYWORDS = 0x08
_CO_GENERATOR = 0x20
_CO_ASYNC_GENERATOR = 0x200

_YIELD_OPS = frozenset(_dis.opmap[name] for name in ('YIELD_VALUE', 'YIELD_FROM')
                       if name in _dis.opmap)

_MISSING = object()


class _LWAbort(BaseException):
    """The execution budget was spent.  Must not be caught by `except:`."""


class _LWRow:
    """One line a lesson code object can execute."""

    __slots__ = ('line', 'stmt', 'hits', 'outer', 'end', 'loop',
                 'head', 'gate', 'tail', 'branch', 'then', 'else_', 'name')

    def __init__(self, line):
        self.line = line
        self.stmt = 0
        self.hits = 0
        self.outer = False
        self.end = line
        self.loop = None
        self.head = False
        self.gate = False
        self.tail = False
        self.branch = None
        self.then = False
        self.else_ = False
        self.name = ''

    def meta(self):
        out = {}
        if self.outer:
            out['outer'] = True
            out['end'] = self.end
        if self.loop is not None:
            out['loop'] = self.loop
            if self.head:
                out['head'] = True
            if self.gate:
                out['gate'] = True
            if self.tail:
                out['tail'] = True
        if self.branch is not None:
            out['branch'] = self.branch
            if self.then:
                out['then'] = True
            if self.else_:
                out['else'] = True
        if self.name:
            out['name'] = self.name
        return out


class _LWState:
    """Everything one compile/run cycle needs."""

    def __init__(self):
        # compiled objects (kept by lw_begin)
        self.src = ''
        self.tree = None
        self.module_code = None
        self.pieces = []            # [(code, is_expr, is_docstring, line)]
        self.rows = []
        self.row_by_line = {}
        self.watch = {}             # line -> [name, ...]
        self.functions = set()      # (co_name, co_firstlineno)
        self.classes = set()
        self.code_ids = set()       # id() of every code object this block compiled
        self.ann_defs = {}          # (co_name, co_firstlineno) -> def info
        # run state
        self.lines = 0
        self.hits = 0
        self.aborted = False
        self.truncated = False
        self.events = []
        self.data_bytes = 0
        self.results = []
        self.calls = {}             # qualname -> [count, self_ms, max_self_ms]
        self.states = {}            # frame or 'module' -> frame state
        self.suspended = set()
        self.raised = set()
        self.seen_codes = set()
        self.ann_obs = {}           # (co_name, first) -> {param: [type, ...]}
        self.error = None
        self.exit = None
        self.traceback = []
        self.traceback_text = ''
        self.frames_data = []
        self.frames_omitted = 0
        self.elapsed_ns = 0
        # hook
        self.installed = False
        self.tool = None
        self.mode = None
        self.in_hook = False
        self.done = False


_S = _LWState()
_MON = getattr(sys, 'monitoring', None)


# ════════════════════════════════════════════════════════════════════════════
# source, AST helpers and the coverage table
# ════════════════════════════════════════════════════════════════════════════

def _lw_register_source(src):
    import linecache
    linecache.cache[FILENAME] = (len(src), None, src.splitlines(True), FILENAME)


def _lw_first(node):
    first = node.lineno
    for deco in getattr(node, 'decorator_list', ()) or ():
        first = min(first, deco.lineno)
    return first


def _lw_is_dunder(name):
    return isinstance(name, str) and len(name) > 4 and name.startswith('__') and name.endswith('__')


def _lw_future_flags(tree):
    flags = 0
    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and node.module == '__future__':
            for alias in node.names:
                feature = getattr(_future, alias.name, None)
                if feature is not None:
                    flags |= feature.compiler_flag
    return flags


def _lw_split(tree, lines):
    out = []
    for node in tree.body:
        first = _lw_first(node)
        last = node.end_lineno or first
        block = lines[first - 1:last]
        text = '\n'.join([block[0].lstrip()] + block[1:]) if block else ''
        out.append([text, first, last, node.lineno])
    return out


def _lw_head(node):
    body = getattr(node, 'body', None)
    if isinstance(body, list) and body and isinstance(body[0], ast.stmt):
        return body[0].lineno
    return (node.end_lineno or node.lineno) + 1


def _lw_roles(node, row):
    kind = type(node).__name__
    if kind in ('For', 'AsyncFor', 'While'):
        row.loop = node.lineno
        head_end = node.lineno if kind == 'While' else (node.iter.end_lineno or node.iter.lineno)
        if node.lineno <= row.line <= head_end:
            row.head = True
            row.gate = kind == 'While'
        if node.body:
            tail = node.body[-1].lineno
            if row.line == tail:
                row.tail = True
                row.loop = node.lineno
                if kind == 'While':
                    row.gate = True
    elif kind == 'If':
        arm = _lw_head(node)
        if node.lineno < arm and node.body and node.body[0].lineno != row.line:
            row.branch = node.lineno
        if node.body and node.body[0].lineno == row.line:
            row.branch = node.lineno
            row.then = True
        if node.orelse and node.orelse[0].lineno == row.line:
            row.branch = node.lineno
            row.else_ = True


def _lw_codes(code, seen=None):
    """Every code object reachable through co_consts, module first."""
    if seen is None:
        seen = []
    if id(code) in {id(c) for c in seen}:
        return seen
    seen.append(code)
    for const in code.co_consts:
        if hasattr(const, 'co_code'):
            _lw_codes(const, seen)
    return seen


def _lw_table(module_code, tree):
    rows = {}
    for code in _lw_codes(module_code):
        if code.co_filename != FILENAME:
            continue
        try:
            lines = code.co_lines()
        except AttributeError:
            lines = ()
        for _start, _end, line in lines:
            if line and line > 0 and line not in rows:
                rows[line] = _LWRow(line)
    for i, node in enumerate(tree.body):
        first = _lw_first(node)
        last = node.end_lineno or first
        for row in rows.values():
            if first <= row.line <= last:
                row.stmt = i + 1
        start = rows.get(first)
        if start is not None:
            start.outer = True
            start.end = last
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            for ln in range(first, _lw_head(node)):
                if ln in rows:
                    rows[ln].name = node.name
        for cur in ast.walk(node):
            ln = getattr(cur, 'lineno', None)
            if ln in rows:
                _lw_roles(cur, rows[ln])
            if isinstance(cur, (ast.For, ast.AsyncFor, ast.While)) and cur.body:
                tail = rows.get(cur.body[-1].lineno)
                if tail is not None:
                    tail.loop = cur.lineno
                    tail.tail = True
                    if isinstance(cur, ast.While):
                        tail.gate = True
        for cur in ast.walk(node):
            if not isinstance(cur, ast.If):
                continue
            bid = cur.lineno
            if bid in rows:
                rows[bid].branch = bid
            if cur.body and cur.body[0].lineno in rows:
                rows[cur.body[0].lineno].branch = bid
                rows[cur.body[0].lineno].then = True
            if cur.orelse and cur.orelse[0].lineno in rows:
                rows[cur.orelse[0].lineno].branch = bid
                rows[cur.orelse[0].lineno].else_ = True
    return [rows[ln] for ln in sorted(rows)]


def _lw_base_name(node):
    while isinstance(node, (ast.Attribute, ast.Subscript, ast.Starred)):
        node = node.value
    return node.id if isinstance(node, ast.Name) else None


def _lw_watch(tree):
    """{line: [watched name, ...]} — first-appearance order, cap 8.

    A bare `Call.func` name is the function being called, not data, so it is
    skipped; `xs.append(...)` still watches `xs` because that Name is the
    attribute's value, not the call's func.
    """
    found = {}

    def add(line, name, col):
        if not name or _lw_is_dunder(name):
            return
        entry = found.setdefault(line, [])
        if any(existing == name for _col, existing in entry):
            return
        entry.append((col, name))

    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            parent = getattr(node, '_lw_parent', None)
            if isinstance(parent, ast.Call) and parent.func is node:
                continue
            add(node.lineno, node.id, node.col_offset)
        elif isinstance(node, (ast.Attribute, ast.Subscript)) and isinstance(node.ctx, (ast.Store, ast.Del)):
            name = _lw_base_name(node.value)
            if name:
                add(node.lineno, name, node.col_offset)
        elif isinstance(node, ast.ExceptHandler) and node.name:
            add(node.lineno, node.name, node.col_offset)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                if alias.asname:
                    add(node.lineno, alias.asname, node.col_offset)
        elif isinstance(node, ast.MatchAs) and node.name:
            add(node.lineno, node.name, node.col_offset)
        elif isinstance(node, ast.MatchStar) and node.name:
            add(node.lineno, node.name, node.col_offset)
        elif isinstance(node, ast.MatchMapping) and node.rest:
            add(node.lineno, node.rest, node.col_offset)
    out = {}
    for line, entries in found.items():
        entries.sort(key=lambda item: item[0])
        out[line] = [name for _col, name in entries[:8]]
    return out


def _lw_attach_parents(tree):
    for node in ast.walk(tree):
        for child in ast.iter_child_nodes(node):
            try:
                child._lw_parent = node
            except (AttributeError, TypeError):
                pass


def _lw_collect_defs(state):
    for node in ast.walk(state.tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            keys = {(node.name, _lw_first(node)), (node.name, node.lineno)}
            args = node.args
            params = []
            for arg in list(args.posonlyargs) + list(args.args) + list(args.kwonlyargs):
                if arg.annotation is not None:
                    params.append((arg.arg, arg.annotation, 'arg'))
            if args.vararg is not None and args.vararg.annotation is not None:
                params.append((args.vararg.arg, args.vararg.annotation, 'vararg'))
            if args.kwarg is not None and args.kwarg.annotation is not None:
                params.append((args.kwarg.arg, args.kwarg.annotation, 'kwarg'))
            for key in keys:
                state.functions.add(key)
                state.ann_defs[key] = {'params': params, 'returns': node.returns,
                                       'vararg': args.vararg.arg if args.vararg else None,
                                       'kwarg': args.kwarg.arg if args.kwarg else None}
        elif isinstance(node, ast.ClassDef):
            state.classes.add((node.name, _lw_first(node)))
            state.classes.add((node.name, node.lineno))


# ════════════════════════════════════════════════════════════════════════════
# values
# ════════════════════════════════════════════════════════════════════════════

def _lw_len(value):
    if isinstance(value, (str, bytes, bytearray, list, tuple, set, frozenset, dict, range)):
        try:
            return len(value)
        except Exception:
            return None
    return None


def _lw_group(value):
    import inspect
    import types
    if inspect.isclass(value):
        return 'class'
    if inspect.isroutine(value) or isinstance(value, (types.BuiltinFunctionType, types.MethodType)):
        return 'function'
    if isinstance(value, types.ModuleType):
        return 'module'
    if _lw_len(value) is not None:
        return 'collection'
    return 'scalar'


def _lw_type(value):
    return 'NoneType' if value is None else type(value).__name__


def _lw_repr(value):
    """Up to 200 chars; never lets user `__repr__` break the engine."""
    try:
        text = repr(value)
    except _LWAbort:
        raise
    except BaseException:
        return '<unrepresentable>'
    return text if len(text) <= 200 else text[:199] + '…'


def _lw_short(text):
    return text if len(text) <= 60 else text[:59] + '…'


def _lw_identity(value):
    """The object whose identity deserves an `id`/aliasing note, or None."""
    if value is None or isinstance(value, (bool, int, float, complex, str, bytes, tuple, frozenset)):
        return None
    if _lw_group(value) in ('function', 'module'):
        return None
    return id(value)


def _lw_describe(namespace, limit=None):
    entries = []
    for name, value in list(namespace.items()):
        if not isinstance(name, str) or _lw_is_dunder(name):
            continue
        entries.append((name, value))
    if limit is not None:
        entries = entries[:limit]
    by_identity = {}
    for name, value in entries:
        key = _lw_identity(value)
        if key is not None:
            by_identity.setdefault(key, []).append(name)
    out = {}
    for name, value in entries:
        key = _lw_identity(value)
        shared = None
        if key is not None:
            others = [other for other in by_identity.get(key, []) if other != name]
            if others:
                shared = sorted(others)[0]
        info = {
            'group': _lw_group(value),
            'type': _lw_type(value),
            'repr': _lw_repr(value),
            'size': _lw_len(value),
        }
        if key is not None:
            info['id'] = '0x%x' % key
        if shared is not None:
            info['shared'] = shared
        out[name] = info
    return out


# ════════════════════════════════════════════════════════════════════════════
# annotations
# ════════════════════════════════════════════════════════════════════════════

def _lw_ann_name(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
        return '%s | %s' % (_lw_ann_name(node.left), _lw_ann_name(node.right))
    if isinstance(node, ast.Subscript):
        inner = node.slice
        if isinstance(inner, ast.Tuple):
            text = ', '.join(_lw_ann_name(e) for e in inner.elts)
        else:
            text = _lw_ann_name(inner)
        return '%s[%s]' % (_lw_ann_name(node.value), text)
    try:
        return ast.unparse(node)
    except Exception:
        return '?'


def _lw_hint(node, namespace):
    try:
        return eval(compile(ast.Expression(body=node), FILENAME, 'eval'), namespace, namespace)
    except _LWAbort:
        raise
    except BaseException:
        return _MISSING


def _lw_checked_named(type_name, hint, namespace):
    import typing
    import types
    if hint is _MISSING or hint is typing.Any or hint is object:
        return True
    if hint is None:
        return type_name == 'NoneType'
    if hint is type(None):
        return type_name == 'NoneType'
    if isinstance(hint, str):
        if hint == type_name:
            return True
        try:
            resolved = eval(hint, dict(namespace))
        except Exception:
            return True
        if isinstance(resolved, str):
            return resolved == type_name
        return _lw_checked_named(type_name, resolved, namespace)
    origin = typing.get_origin(hint)
    if origin is typing.Union or origin is types.UnionType:
        return any(_lw_checked_named(type_name, arm, namespace) for arm in typing.get_args(hint))
    if origin is not None:
        if origin is type(None):
            return type_name == 'NoneType'
        name = getattr(origin, '__name__', None)
        return True if name is None else name == type_name
    if isinstance(hint, type):
        return hint.__name__ == type_name
    return True


def _lw_hint_ok(value, hint, namespace):
    return _lw_checked_named(_lw_type(value), hint, namespace)


def _lw_annotate_start(frame, code):
    state = _S
    key = (code.co_name, code.co_firstlineno)
    info = state.ann_defs.get(key)
    if info is None:
        return
    local = frame.f_locals
    entry = state.ann_obs.setdefault(key, {})
    for name, _annotation, kind in info['params']:
        if name not in local:
            continue
        value = local[name]
        types = entry.setdefault(name, [])
        if kind == 'arg':
            observed = [_lw_type(value)]
        elif kind == 'vararg':
            try:
                observed = [_lw_type(item) for item in value]
            except _LWAbort:
                raise
            except BaseException:
                observed = [_lw_type(value)]
        else:
            try:
                observed = [_lw_type(item) for item in value.values()]
            except _LWAbort:
                raise
            except BaseException:
                observed = [_lw_type(value)]
        for item in observed:
            if item not in types:
                types.append(item)


def _lw_annotate_return(frame, code, value):
    state = _S
    key = (code.co_name, code.co_firstlineno)
    info = state.ann_defs.get(key)
    if info is None or info['returns'] is None:
        return
    entry = state.ann_obs.setdefault(key, {})
    types = entry.setdefault('@ret', [])
    name = _lw_type(value)
    if name not in types:
        types.append(name)


# ════════════════════════════════════════════════════════════════════════════
# run state, depth and timing
# ════════════════════════════════════════════════════════════════════════════

def _lw_begin():
    """Zero run state; keep every compiled object and table row."""
    state = _S
    for row in state.rows:
        row.hits = 0
    state.lines = 0
    state.hits = 0
    state.aborted = False
    state.truncated = False
    state.events = []
    state.data_bytes = 0
    state.results = []
    state.calls = {}
    state.states = {}
    state.suspended = set()
    state.raised = set()
    state.seen_codes = set()
    state.ann_obs = {}
    state.error = None
    state.exit = None
    state.traceback = []
    state.traceback_text = ''
    state.frames_data = []
    state.frames_omitted = 0
    state.elapsed_ns = 0
    state.in_hook = False
    state.done = False
    return '1'


def _lw_depth(frame):
    code = frame.f_code
    if code.co_filename != FILENAME or code.co_name == '<module>':
        return 0
    depth = 1
    back = frame.f_back
    while back is not None:
        other = back.f_code
        if other.co_filename == FILENAME and other.co_name != '<module>':
            depth += 1
            if depth >= 12:
                return 12
        back = back.f_back
    return depth


def _lw_is_function(code):
    return (code.co_name, code.co_firstlineno) in _S.functions


def _lw_is_class_body(code):
    return (code.co_name, code.co_firstlineno) in _S.classes


def _lw_frame_state(frame, depth):
    key = 'module' if depth == 0 else frame
    state = _S.states.get(key)
    if state is None:
        code = frame.f_code
        is_fn = _lw_is_function(code)
        state = {
            'key': key,
            'depth': depth,
            'fn': code.co_name,
            'code': code,
            'prev': {},
            'pending': None,
            'start': None,
            'child': 0.0,
            'parent': _lw_parent_key(frame) if depth else None,
            'is_fn': is_fn,
            'qual': code.co_qualname if hasattr(code, 'co_qualname') else code.co_name,
        }
        _S.states[key] = state
    return state


def _lw_parent_key(frame):
    back = frame.f_back
    while back is not None:
        code = back.f_code
        if code.co_filename == FILENAME:
            return 'module' if code.co_name == '<module>' else back
        back = back.f_back
    return None


def _lw_finish_interval(state):
    if state is None or state.get('start') is None:
        return
    now = time.perf_counter_ns()
    elapsed = (now - state['start']) / 1_000_000.0
    state['start'] = None
    child = state.get('child', 0.0)
    state['child'] = 0.0
    self_ms = elapsed - child
    if self_ms < 0.0:
        self_ms = 0.0
    qual = state.get('qual')
    if state.get('is_fn') and qual:
        record = _S.calls.setdefault(qual, [0, 0.0, 0.0])
        record[1] += self_ms
        if self_ms > record[2]:
            record[2] = self_ms
    parent = state.get('parent')
    if parent is not None:
        upper = _S.states.get(parent)
        if upper is not None:
            upper['child'] = upper.get('child', 0.0) + elapsed


# ════════════════════════════════════════════════════════════════════════════
# event recording
# ════════════════════════════════════════════════════════════════════════════

def _lw_cost(values):
    total = 0
    for value in values:
        if isinstance(value, str):
            total += len(value)
    return total


def _lw_record(event, cost):
    if _S.truncated:
        return False
    if len(_S.events) >= DATA_EVENTS or _S.data_bytes + cost > DATA_CHARS:
        _S.truncated = True
        return False
    _S.events.append(event)
    _S.data_bytes += cost
    return True


def _lw_hit(line):
    state = _S
    state.lines += 1
    row = state.row_by_line.get(line)
    if row is not None:
        row.hits += 1
        state.hits += 1
    else:
        state.hits += 1
    if state.lines >= EXEC_LIMIT:
        state.aborted = True
        raise _LWAbort()


def _lw_flush(state, local, globs=None):
    pending = state.get('pending')
    if pending is None:
        return
    state['pending'] = None
    if _S.truncated:
        return
    line = pending
    names = _S.watch.get(line) or ()
    data = []
    before = _S.in_hook
    _S.in_hook = True
    try:
        for name in names:
            if name in local:
                source = local
            elif globs is not None and name in globs:
                source = globs
            else:
                continue
            try:
                value = source[name]
            except _LWAbort:
                raise
            except BaseException:
                continue
            group = _lw_group(value)
            if group in ('function', 'module'):
                continue
            text = _lw_repr(value)
            short = _lw_short(text)
            changed = name in state['prev'] and state['prev'][name] != text
            state['prev'][name] = text
            item = [name, short]
            if changed:
                item.append(1)
            data.append(item)
    finally:
        _S.in_hook = before
    cost = _lw_cost([state['fn']]) + sum(_lw_cost(item) for item in data)
    _lw_record(['l', line, state['fn'], state['depth'], data], cost)


def _lw_args(frame):
    code = frame.f_code
    count = code.co_argcount + code.co_kwonlyargcount
    names = list(code.co_varnames[:count])
    index = count
    if code.co_flags & CO_VARARGS:
        if index < len(code.co_varnames):
            names.append(code.co_varnames[index])
        index += 1
    if code.co_flags & CO_VARKEYWORDS:
        if index < len(code.co_varnames):
            names.append(code.co_varnames[index])
    local = frame.f_locals
    out = []
    before = _S.in_hook
    _S.in_hook = True
    try:
        for name in names[:8]:
            if name not in local:
                continue
            out.append([name, _lw_short(_lw_repr(local[name]))])
    finally:
        _S.in_hook = before
    return out


def _lw_enter(frame, kind):
    """PY_START / settrace call: a fresh frame, or a generator resume."""
    state = _S
    depth = _lw_depth(frame)
    key = 'module' if depth == 0 else frame
    existing = state.states.get(key)
    if existing is not None and key != 'module' and frame in state.suspended:
        _lw_resume(frame, emit=(kind == 'start'))
        return
    info = _lw_frame_state(frame, depth)
    info['depth'] = depth
    info['start'] = time.perf_counter_ns()
    info['child'] = 0.0
    code = frame.f_code
    if depth == 0:
        return
    if info.get('is_fn'):
        record = state.calls.setdefault(info['qual'], [0, 0.0, 0.0])
        record[0] += 1
        if kind == 'start' and not state.truncated:
            back = frame.f_back
            line = code.co_firstlineno
            if back is not None and back.f_code.co_filename == FILENAME:
                line = back.f_lineno
            args = _lw_args(frame)
            cost = _lw_cost([info['fn']]) + sum(_lw_cost(item) for item in args)
            _lw_record(['c', line, info['fn'], depth, args], cost)
        _lw_annotate_start(frame, code)


def _lw_line_event(frame, line):
    state = _S
    depth = _lw_depth(frame)
    key = 'module' if depth == 0 else frame
    info = state.states.get(key)
    if info is None:
        info = _lw_frame_state(frame, depth)
    if state.in_hook:
        return
    _lw_flush(info, frame.f_locals, frame.f_globals)
    info['pending'] = line


def _lw_return_event(frame, value):
    state = _S
    depth = _lw_depth(frame)
    key = 'module' if depth == 0 else frame
    info = state.states.get(key)
    if info is None:
        info = _lw_frame_state(frame, depth)
    if state.in_hook:
        return
    _lw_flush(info, frame.f_locals, frame.f_globals)
    if depth == 0:
        info['pending'] = None
        state.suspended.discard(frame)
        return
    if info.get('is_fn'):
        if not state.truncated:
            text = _lw_short(_lw_repr(value))
            _lw_record(['r', frame.f_lineno, info['fn'], depth, text],
                       _lw_cost([info['fn'], text]))
        _lw_annotate_return(frame, frame.f_code, value)
    _lw_finish_interval(info)
    state.suspended.discard(frame)
    state.raised.discard(frame)
    state.states.pop(key, None)


def _lw_yield_event(frame, value):
    state = _S
    depth = _lw_depth(frame)
    key = 'module' if depth == 0 else frame
    info = state.states.get(key)
    if info is None:
        info = _lw_frame_state(frame, depth)
    if state.in_hook:
        return
    _lw_flush(info, frame.f_locals, frame.f_globals)
    if info.get('is_fn') and not state.truncated:
        text = _lw_short(_lw_repr(value))
        _lw_record(['y', frame.f_lineno, info['fn'], depth, text],
                   _lw_cost([info['fn'], text]))
    _lw_finish_interval(info)
    state.suspended.add(frame)


def _lw_resume(frame, emit=True):
    state = _S
    depth = _lw_depth(frame)
    key = 'module' if depth == 0 else frame
    info = state.states.get(key)
    if info is None:
        info = _lw_frame_state(frame, depth)
    info['depth'] = depth
    info['start'] = time.perf_counter_ns()
    info['child'] = 0.0
    state.suspended.discard(frame)
    if state.in_hook or not emit:
        return
    if info.get('is_fn'):
        _lw_record(['s', frame.f_lineno, info['fn'], depth], _lw_cost([info['fn']]))


def _lw_unwind_event(frame):
    state = _S
    depth = _lw_depth(frame)
    key = 'module' if depth == 0 else frame
    info = state.states.get(key)
    if info is None:
        return
    info['pending'] = None
    if depth != 0:
        _lw_finish_interval(info)
        state.states.pop(key, None)
    else:
        info['start'] = None
    state.suspended.discard(frame)
    state.raised.discard(frame)


# ════════════════════════════════════════════════════════════════════════════
# the monitoring hook
# ════════════════════════════════════════════════════════════════════════════

def _lw_guard():
    if _S.aborted:
        raise _LWAbort()


def _lw_mine(code):
    """True for code objects this block compiled, this run's only traceable
    source. A shared session keeps earlier blocks' functions alive; their
    line numbers map to another block's source and must never be traced here."""
    return code.co_filename == FILENAME and id(code) in _S.code_ids


def _lw_track_code(code):
    _S.seen_codes.add(code)
    if _MON is not None and _S.tool is not None:
        try:
            _MON.set_local_events(_S.tool, code, _MON.events.LINE)
        except (AttributeError, ValueError):
            pass


def _lw_mon_start(code, offset):
    if not _lw_mine(code):
        return
    _lw_guard()
    frame = sys._getframe(1)
    _lw_track_code(code)
    _lw_enter(frame, 'start')


def _lw_mon_line(code, line):
    if not _lw_mine(code):
        return
    _lw_guard()
    frame = sys._getframe(1)
    _lw_hit(line)
    _lw_line_event(frame, line)


def _lw_mon_return(code, offset, retval):
    if not _lw_mine(code):
        return
    _lw_guard()
    frame = sys._getframe(1)
    _lw_return_event(frame, retval)


def _lw_mon_yield(code, offset, retval):
    if not _lw_mine(code):
        return
    _lw_guard()
    frame = sys._getframe(1)
    _lw_yield_event(frame, retval)


def _lw_mon_resume(code, offset):
    if not _lw_mine(code):
        return
    _lw_guard()
    frame = sys._getframe(1)
    _lw_track_code(code)
    _lw_resume(frame, emit=True)


def _lw_mon_throw(code, offset, exc):
    if not _lw_mine(code):
        return
    _lw_guard()
    frame = sys._getframe(1)
    _lw_track_code(code)
    _lw_resume(frame, emit=False)


def _lw_mon_unwind(code, offset, exc):
    if not _lw_mine(code):
        return
    _lw_guard()
    frame = sys._getframe(1)
    _lw_unwind_event(frame)


def _lw_monitor_callbacks():
    return (
        ('PY_START', _lw_mon_start),
        ('PY_RETURN', _lw_mon_return),
        ('PY_UNWIND', _lw_mon_unwind),
        ('PY_YIELD', _lw_mon_yield),
        ('PY_RESUME', _lw_mon_resume),
        ('PY_THROW', _lw_mon_throw),
    )


def _lw_pick_tool():
    if _MON is None:
        return None
    for tool in range(6):
        try:
            if _MON.get_tool(tool) is None:
                _MON.use_tool_id(tool, 'didact')
                return tool
        except (AttributeError, ValueError):
            continue
    return None


def _lw_install_monitor():
    tool = _lw_pick_tool()
    if tool is None:
        return False
    _S.tool = tool
    events = _MON.events
    mask = 0
    for name, callback in _lw_monitor_callbacks():
        flag = getattr(events, name, None)
        if flag is None:
            continue
        try:
            _MON.register_callback(tool, flag, callback)
            mask |= flag
        except (AttributeError, ValueError):
            continue
    try:
        _MON.register_callback(tool, events.LINE, _lw_mon_line)
    except (AttributeError, ValueError):
        return False
    try:
        _MON.set_events(tool, mask)
    except ValueError:
        _S.tool = tool
        return False
    return True


def _lw_remove_monitor():
    if _MON is None or _S.tool is None:
        return
    tool = _S.tool
    events = _MON.events
    for name, _callback in _lw_monitor_callbacks():
        flag = getattr(events, name, None)
        if flag is None:
            continue
        try:
            _MON.register_callback(tool, flag, None)
        except (AttributeError, ValueError):
            pass
    try:
        _MON.register_callback(tool, events.LINE, None)
    except (AttributeError, ValueError):
        pass
    try:
        _MON.set_events(tool, 0)
    except ValueError:
        pass
    for code in list(_S.seen_codes):
        try:
            _MON.set_local_events(tool, code, 0)
        except (AttributeError, ValueError):
            pass
    try:
        _MON.free_tool_id(tool)
    except (AttributeError, ValueError):
        pass
    _S.tool = None


# ════════════════════════════════════════════════════════════════════════════
# the settrace fallback — identical events
# ════════════════════════════════════════════════════════════════════════════

def _lw_is_yield_event(frame):
    code = frame.f_code
    if not (code.co_flags & (_CO_GENERATOR | _CO_ASYNC_GENERATOR)):
        return False
    lasti = frame.f_lasti
    if lasti < 0 or lasti >= len(code.co_code):
        return False
    return code.co_code[lasti] in _YIELD_OPS


def _lw_settrace(frame, event, arg):
    code = frame.f_code
    if not _lw_mine(code):
        return None
    if _S.aborted:
        raise _LWAbort()
    if event == 'call':
        if frame in _S.suspended:
            _lw_resume(frame, emit=True)
        else:
            _lw_enter(frame, 'start')
        return _lw_settrace
    if event == 'line':
        _S.raised.discard(frame)
        _lw_hit(frame.f_lineno)
        _lw_line_event(frame, frame.f_lineno)
    elif event == 'return':
        if _lw_is_yield_event(frame):
            _lw_yield_event(frame, arg)
        elif frame in _S.raised and arg is None:
            _lw_unwind_event(frame)
        else:
            _lw_return_event(frame, arg)
    elif event == 'exception':
        _S.raised.add(frame)
    return _lw_settrace


# ════════════════════════════════════════════════════════════════════════════
# failure story
# ════════════════════════════════════════════════════════════════════════════

def _lw_clear_failure():
    state = _S
    state.error = None
    state.exit = None
    state.traceback = []
    state.traceback_text = ''
    state.frames_data = []
    state.frames_omitted = 0


def _lw_budget_failure():
    state = _S
    _lw_clear_failure()
    state.error = ('ExecutionBudget: stopped after %s executed lines '
                   '— the block may not terminate' % format(EXEC_LIMIT, ','))
    state.traceback = []
    state.traceback_text = ''
    state.frames_data = []
    state.frames_omitted = 0


def _lw_system_exit(exc):
    state = _S
    _lw_clear_failure()
    code = exc.code
    if code is None:
        number = 0
    elif isinstance(code, int):
        number = code
    else:
        try:
            sys.stderr.write(str(code) + '\n')
        except BaseException:
            pass
        number = 1
    state.exit = 'exit(%d)' % number


def _lw_failure_slice(total):
    if total <= 30:
        return list(range(total)), 0
    return list(range(10)) + list(range(total - 20, total)), total - 30


def _lw_fail(exc):
    state = _S
    _lw_clear_failure()
    try:
        message = str(exc)
    except _LWAbort:
        raise
    except BaseException:
        message = '<unprintable>'
    state.error = '%s: %s' % (type(exc).__name__, message)

    tb = exc.__traceback__
    lesson = []
    while tb is not None:
        frame = tb.tb_frame
        if _lw_mine(frame.f_code):
            lesson.append((frame, tb.tb_lineno))
        tb = tb.tb_next
    keep, omitted = _lw_failure_slice(len(lesson))
    state.frames_omitted = omitted
    state.traceback = [[lesson[i][0].f_code.co_name, lesson[i][1]] for i in keep]
    frames = []
    for i in keep:
        frame, line = lesson[i]
        frames.append({'fn': frame.f_code.co_name, 'line': line,
                       'locals': _lw_describe(frame.f_locals, limit=40)})
    state.frames_data = frames

    try:
        # Frames from this block only: an earlier block's function keeps
        # line numbers that map to its own source, not this block's.
        summaries = [traceback.FrameSummary(FILENAME, lesson[i][1],
                                            lesson[i][0].f_code.co_name)
                     for i in keep]
        text = ''.join(['Traceback (most recent call last):\n',
                        *traceback.StackSummary.from_list(summaries).format(),
                        *traceback.format_exception_only(type(exc), exc)])
    except _LWAbort:
        raise
    except BaseException:
        text = '%s: %s\n' % (type(exc).__name__, message)
    state.traceback_text = text
    if lesson:
        frame, line = lesson[-1]
        try:
            depth = _lw_depth(frame)
        except BaseException:
            depth = 0
        error = state.error or ''
        _lw_record(['e', line, frame.f_code.co_name, depth, error],
                   _lw_cost([frame.f_code.co_name, error]))
    return lw_fail_exc()


# ════════════════════════════════════════════════════════════════════════════
# API
# ════════════════════════════════════════════════════════════════════════════

def lw_check(src):
    """CPython's syntax verdict, line number included: JSON or None."""
    try:
        compile(src, FILENAME, 'exec')
    except SyntaxError as exc:
        return json.dumps([exc.lineno or 1, '%s: %s' % (type(exc).__name__, exc.msg)])
    except ValueError as exc:
        return json.dumps([0, 'ValueError: %s' % exc])
    return None


def lw_compile(src):
    """Parse, compile the tables and the pieces, then zero the run."""
    global _S
    if _S.installed:
        lw_stop()
    state = _LWState()
    _S = state
    state.src = src
    _lw_register_source(src)
    state.tree = ast.parse(src, FILENAME)
    _lw_attach_parents(state.tree)
    state.module_code = compile(state.tree, FILENAME, 'exec', dont_inherit=True)
    flags = _lw_future_flags(state.tree)
    for index, node in enumerate(state.tree.body):
        is_doc = (index == 0 and isinstance(node, ast.Expr)
                  and isinstance(node.value, ast.Constant)
                  and isinstance(node.value.value, str))
        is_expr = isinstance(node, ast.Expr) and not is_doc
        if is_expr:
            piece = ast.Expression(body=node.value)
            ast.fix_missing_locations(piece)
            code = compile(piece, FILENAME, 'eval', flags=flags, dont_inherit=True)
        else:
            piece = ast.Module(body=[node], type_ignores=[])
            ast.fix_missing_locations(piece)
            code = compile(piece, FILENAME, 'exec', flags=flags, dont_inherit=True)
        state.pieces.append((code, is_expr, is_doc, node.lineno))
    # Only code objects compiled for THIS block may be traced: a shared
    # session can call a function defined by an earlier block, and those
    # line numbers belong to that block's source, not this one.
    state.code_ids = set()
    for piece, _expr, _doc, _line in state.pieces:
        for code in _lw_codes(piece):
            state.code_ids.add(id(code))
    state.rows = _lw_table(state.module_code, state.tree)
    state.row_by_line = {row.line: row for row in state.rows}
    state.watch = _lw_watch(state.tree)
    _lw_collect_defs(state)
    return _lw_begin()


def lw_begin():
    """Zero run state, keep the compiled objects."""
    return _lw_begin()


def lw_split_json(src):
    """Top-level statements: [[text, first, last, node], …]."""
    return json.dumps(_lw_split(ast.parse(src, FILENAME), src.split('\n')), sort_keys=True)


def lw_mode():
    if _S.mode:
        return _S.mode
    if _MON is None:
        return 'settrace'
    for tool in range(6):
        try:
            if _MON.get_tool(tool) is None:
                return 'monitoring'
        except (AttributeError, ValueError):
            continue
    return 'settrace'


def lw_start():
    state = _S
    if state.installed:
        return state.mode or lw_mode()
    state.installed = True
    if _MON is not None and _lw_install_monitor():
        state.mode = 'monitoring'
        return 'monitoring'
    state.mode = 'settrace'
    sys.settrace(_lw_settrace)
    return 'settrace'


def lw_stop():
    state = _S
    state.installed = False
    if state.mode == 'monitoring' or (_MON is not None and state.tool is not None):
        _lw_remove_monitor()
    try:
        sys.settrace(None)
    except BaseException:
        pass
    state.mode = None
    state.in_hook = False
    return '1'


def _lw_exec_piece(ns, index):
    code, is_expr, _is_doc, line = _S.pieces[index]
    if is_expr:
        value = eval(code, ns, ns)
        if value is not None:
            _S.results.append([line, _lw_repr(value)])
        return value
    exec(code, ns, ns)
    return None


def _lw_pending_error():
    state = _S
    info = state.states.get('module')
    if info is not None:
        info['pending'] = None
    for key, info in list(state.states.items()):
        if key != 'module':
            info['pending'] = None


def _lw_flush_module(ns):
    info = _S.states.get('module')
    if info is not None:
        _lw_flush(info, ns, ns)


def _lw_run_pieces(ns, start, end, watch):
    state = _S
    state.done = False
    if watch:
        lw_start()
    began = time.perf_counter_ns()
    status = 'done'
    try:
        for index in range(start, end):
            _lw_exec_piece(ns, index)
    except _LWAbort:
        status = 'error'
        if watch:
            lw_stop()
        _lw_pending_error()
        _lw_budget_failure()
        state.aborted = True
    except SystemExit as exc:
        status = 'exit'
        if watch:
            lw_stop()
        _lw_pending_error()
        _lw_system_exit(exc)
    except BaseException as exc:
        status = 'error'
        if watch:
            lw_stop()
        _lw_pending_error()
        if state.aborted:
            _lw_budget_failure()
        else:
            _lw_fail(exc)
    finally:
        state.elapsed_ns += time.perf_counter_ns() - began
        if watch:
            lw_stop()
    if status == 'done' and state.aborted:
        status = 'error'
        _lw_pending_error()
        _lw_budget_failure()
    if status == 'done':
        _lw_flush_module(ns)
    state.done = True
    return status


def lw_run_one(ns, index, watch=True):
    """Execute one top-level statement; '1', '0', 'error' or 'exit'."""
    total = len(_S.pieces)
    if index < 0 or index >= total:
        return '0'
    status = _lw_run_pieces(ns, index, index + 1, watch)
    return '1' if status == 'done' else status


def lw_run_range(ns, start, watch=True):
    """Execute statements from `start` to the end; 'done' | 'error' | 'exit'."""
    total = len(_S.pieces)
    if start < 0:
        start = 0
    if start > total:
        start = total
    return _lw_run_pieces(ns, start, total, watch)


def lw_trace():
    return json.dumps([[row.line, row.stmt, row.hits, row.meta()]
                       for row in _S.rows], sort_keys=True)


def lw_flow():
    state = _S
    loops = {}
    branches = {}
    for row in state.rows:
        if row.loop is not None:
            loops.setdefault(row.loop, 0)
            if row.tail:
                loops[row.loop] += row.hits
        if row.branch is not None and (row.then or row.else_):
            entry = branches.setdefault(row.branch, [0, 0])
            if row.then:
                entry[0] += row.hits
            if row.else_:
                entry[1] += row.hits
    out_loops = [[line, loops[line]] for line in sorted(loops)]
    out_branches = [[line, branches[line]] for line in sorted(branches)]
    return json.dumps({'hits': state.hits, 'overflow': state.aborted,
                       'data_truncated': state.truncated,
                       'loops': out_loops, 'branches': out_branches}, sort_keys=True)


def lw_events():
    state = _S
    calls = [[name, record[0], round(record[1], 3), round(record[2], 3)]
             for name, record in sorted(state.calls.items())]
    return json.dumps({'events': state.events, 'truncated': state.truncated,
                       'lines': state.lines,
                       'elapsed_ms': round(state.elapsed_ns / 1_000_000.0, 1),
                       'calls': calls}, sort_keys=True)


def lw_results():
    return json.dumps(_S.results, sort_keys=True)


def lw_snapshot(ns):
    return json.dumps(_lw_describe(ns), sort_keys=True)


def lw_fail_exc():
    state = _S
    return json.dumps({'error': state.error, 'traceback': state.traceback,
                       'text': state.traceback_text,
                       'frames': state.frames_data,
                       'frames_omitted': state.frames_omitted,
                       'exit': state.exit}, sort_keys=True)


def lw_annotations(ns):
    state = _S
    out = []
    if state.tree is None:
        return json.dumps(out)
    for node in state.tree.body:
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            name = node.target.id
            if name not in ns:
                continue
            hint = _lw_hint(node.annotation, ns)
            out.append([name, _lw_ann_name(node.annotation), _lw_type(ns[name]),
                        _lw_checked_named(_lw_type(ns[name]), hint, ns)])
    for node in ast.walk(state.tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        keys = [(node.name, _lw_first(node)), (node.name, node.lineno)]
        info = state.ann_defs.get(keys[0])
        if info is None:
            continue
        observed = {}
        for key in keys:
            for name, types in state.ann_obs.get(key, {}).items():
                bucket = observed.setdefault(name, [])
                for item in types:
                    if item not in bucket:
                        bucket.append(item)
        for name, annotation, _kind in info['params']:
            hints = observed.get(name, [])
            text = ', '.join(hints) if hints else 'not called'
            ok = all(_lw_checked_named(item, _lw_hint(annotation, ns), ns)
                     for item in hints)
            out.append(['%s(%s)' % (node.name, name), _lw_ann_name(annotation), text, ok])
        if info['returns'] is not None:
            hints = observed.get('@ret', [])
            text = ', '.join(hints) if hints else 'not returned'
            ok = all(_lw_checked_named(item, _lw_hint(info['returns'], ns), ns)
                     for item in hints)
            out.append(['%s →' % node.name, _lw_ann_name(info['returns']), text, ok])
    return json.dumps(out, sort_keys=True)
