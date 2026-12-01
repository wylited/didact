// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { mountSite } from '../src/site';
import type { MountOptions, PageSpec, SiteHandle } from '../src/site';
import { readingProgress } from '../src/site-progress';
import { fakeKernel } from './fake-kernel';

const PAGES: PageSpec[] = [
  { title: 'One', orgSource: '#+TITLE: One\n\nFirst prose page.\n' },
  { title: 'Two', orgSource: '#+TITLE: Two\n\nSecond prose page.\n' },
  { title: 'Three', orgSource: '#+TITLE: Three\n\nThird prose page.\n' },
];

const STABLE: PageSpec = {
  title: 'Stable Lesson',
  file: 'stable.org',
  orgSource: '#+TITLE: Stable Lesson\n\nJust prose.\n',
};

const EXERCISE: PageSpec = {
  title: 'Drill',
  file: 'drill.org',
  orgSource:
    '#+TITLE: Drill\n\n'
    + '#+EXERCISE: Run the program\n'
    + '#+CHECK: hello from fake kernel\n'
    + '#+BEGIN_SRC mips\naddi $t0, $zero, 1\n#+END_SRC\n',
};

interface Mounted {
  handle: SiteHandle;
  root: HTMLElement;
}

const handles: SiteHandle[] = [];
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const handle of handles.splice(0)) handle.dispose();
  location.hash = '';
  document.body.replaceChildren();
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key !== null && (key.startsWith('didact:progress:')
        || key.startsWith('didact:code:'))) keys.push(key);
    }
    for (const key of keys) window.localStorage.removeItem(key);
  } catch {
    /* storage denied: nothing was stored */
  }
});

function mount(pages: PageSpec[], extra: Partial<MountOptions> = {}): Mounted {
  const { kernel } = fakeKernel('mips');
  const root = document.createElement('div');
  document.body.appendChild(root);
  const handle = mountSite({ root, kernels: [kernel], pages, fonts: false, ...extra });
  handles.push(handle);
  return { handle, root };
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

interface Metrics {
  scrollTop: number;
  scrollHeight: number;
  viewportHeight: number;
}

/** Pin the scroll geometry the bar reads; returns a restore function. */
function mockMetrics(metrics: Metrics): () => void {
  const saved = {
    scrollY: Object.getOwnPropertyDescriptor(window, 'scrollY'),
    innerHeight: Object.getOwnPropertyDescriptor(window, 'innerHeight'),
    scrollHeight: Object.getOwnPropertyDescriptor(document.documentElement, 'scrollHeight'),
  };
  Object.defineProperty(window, 'scrollY', {
    configurable: true,
    get: () => metrics.scrollTop,
  });
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    get: () => metrics.viewportHeight,
  });
  Object.defineProperty(document.documentElement, 'scrollHeight', {
    configurable: true,
    get: () => metrics.scrollHeight,
  });
  return () => {
    const restore = (target: object, key: string, descriptor?: PropertyDescriptor): void => {
      if (descriptor === undefined) delete (target as Record<string, unknown>)[key];
      else Object.defineProperty(target, key, descriptor);
    };
    restore(window, 'scrollY', saved.scrollY);
    restore(window, 'innerHeight', saved.innerHeight);
    restore(document.documentElement, 'scrollHeight', saved.scrollHeight);
  };
}

/** Capture rAF callbacks so a throttled scroll update can be flushed. */
function captureFrames(): {
  flush: () => void;
  pending: () => number;
  restore: () => void;
} {
  const queue: FrameRequestCallback[] = [];
  const original = window.requestAnimationFrame;
  window.requestAnimationFrame = ((callback: FrameRequestCallback): number => {
    queue.push(callback);
    return queue.length;
  }) as typeof window.requestAnimationFrame;
  return {
    flush(): void {
      while (queue.length > 0) queue.shift()!(0);
    },
    pending: (): number => queue.length,
    restore(): void {
      window.requestAnimationFrame = original;
    },
  };
}

const bar = (root: HTMLElement): HTMLElement =>
  root.querySelector<HTMLElement>("[data-test='bottom-bar']")!;
const track = (root: HTMLElement): HTMLElement =>
  root.querySelector<HTMLElement>("[data-test='reading-progress']")!;
const fill = (root: HTMLElement): HTMLElement =>
  root.querySelector<HTMLElement>("[data-test='reading-fill']")!;
const position = (root: HTMLElement): HTMLElement =>
  root.querySelector<HTMLElement>("[data-test='bottom-position']")!;
const state = (root: HTMLElement): HTMLElement =>
  root.querySelector<HTMLElement>("[data-test='bottom-state']")!;

function scroll(): void {
  window.dispatchEvent(new Event('scroll'));
}

describe('readingProgress', () => {
  it('is the clamped scroll fraction', () => {
    expect(readingProgress({ scrollTop: 0, scrollHeight: 3000, viewportHeight: 1000 }))
      .toBe(0);
    expect(readingProgress({ scrollTop: 1000, scrollHeight: 3000, viewportHeight: 1000 }))
      .toBe(0.5);
    expect(readingProgress({ scrollTop: 2000, scrollHeight: 3000, viewportHeight: 1000 }))
      .toBe(1);
    expect(readingProgress({ scrollTop: -40, scrollHeight: 3000, viewportHeight: 1000 }))
      .toBe(0);
    expect(readingProgress({ scrollTop: 9000, scrollHeight: 3000, viewportHeight: 1000 }))
      .toBe(1);
  });

  it('a page that cannot scroll counts as fully read', () => {
    expect(readingProgress({ scrollTop: 0, scrollHeight: 800, viewportHeight: 1000 }))
      .toBe(1);
    expect(readingProgress({ scrollTop: 0, scrollHeight: 1000, viewportHeight: 1000 }))
      .toBe(1);
  });

  it('unusable metrics count as fully read', () => {
    expect(readingProgress({
      scrollTop: Number.NaN,
      scrollHeight: 3000,
      viewportHeight: 1000,
    })).toBe(1);
    expect(readingProgress({
      scrollTop: 0,
      scrollHeight: Number.POSITIVE_INFINITY,
      viewportHeight: 1000,
    })).toBe(1);
  });
});

describe('mountSite: persistent lesson progress bar', () => {
  it('sits at the viewport bottom with position, state, and progressbar aria', () => {
    cleanups.push(mockMetrics({ scrollTop: 0, scrollHeight: 3000, viewportHeight: 1000 }));
    const { root } = mount(PAGES);

    expect(bar(root).className).toBe('lw-bottom-bar');
    // appended after the layout so nothing scrolls it away
    expect(root.lastElementChild).toBe(bar(root));

    expect(position(root).textContent).toBe('1 / 3');
    expect(position(root).getAttribute('aria-label')).toBe('Lesson 1 of 3');
    expect(state(root).textContent).toBe('Not complete');

    const reading = track(root);
    expect(reading.getAttribute('role')).toBe('progressbar');
    expect(reading.getAttribute('aria-label')).toBe('Lesson reading progress');
    expect(reading.getAttribute('aria-valuemin')).toBe('0');
    expect(reading.getAttribute('aria-valuemax')).toBe('100');
    expect(reading.getAttribute('aria-valuenow')).toBe('0');
    expect(reading.getAttribute('tabindex')).toBeNull();
    expect(fill(root).style.width).toBe('0%');
  });

  it('the document reserves the bar height and the bar is print-hidden', () => {
    const { root } = mount(PAGES);
    expect(root.classList.contains('lw-has-bottom-bar')).toBe(true);

    // theme.css cannot lay out in happy-dom, so pin the CSS contract
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../src/theme.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toContain('.lw-site.lw-has-bottom-bar .lw-doc-pane {');
    expect(css).toContain('padding-bottom: calc(4rem + var(--lw-bottom-bar-h));');
    expect(css).toMatch(/@media print \{[^}]*\.lw-bottom-bar \{ display: none; \}/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s+\.lw-reading-fill \{ transition: none; \}/);
  });

  it('updates the reading line from scroll metrics, rAF-throttled', () => {
    const metrics: Metrics = { scrollTop: 1000, scrollHeight: 3000, viewportHeight: 1000 };
    cleanups.push(mockMetrics(metrics));
    const frames = captureFrames();
    cleanups.push(frames.restore);
    const { root } = mount(PAGES);

    // route application reads the current position immediately
    expect(fill(root).style.width).toBe('50%');
    expect(track(root).getAttribute('aria-valuenow')).toBe('50');

    metrics.scrollTop = 1500;
    scroll();
    scroll();
    expect(frames.pending()).toBe(1);
    expect(fill(root).style.width).toBe('50%');
    frames.flush();
    expect(fill(root).style.width).toBe('75%');
    expect(track(root).getAttribute('aria-valuenow')).toBe('75');
    expect(track(root).getAttribute('aria-valuetext')).toBe('75% read');
  });

  it('a page too short to scroll reads as full', () => {
    const metrics: Metrics = { scrollTop: 0, scrollHeight: 800, viewportHeight: 1000 };
    cleanups.push(mockMetrics(metrics));
    const { root } = mount(PAGES);
    expect(fill(root).style.width).toBe('100%');
    expect(track(root).getAttribute('aria-valuenow')).toBe('100');
  });

  it('a route change resets position and the reading line to the new page', () => {
    const metrics: Metrics = { scrollTop: 2000, scrollHeight: 3000, viewportHeight: 1000 };
    cleanups.push(mockMetrics(metrics));
    const frames = captureFrames();
    cleanups.push(frames.restore);
    const { root } = mount(PAGES);
    expect(fill(root).style.width).toBe('100%');

    metrics.scrollTop = 0;
    location.hash = '#/two';
    window.dispatchEvent(new Event('hashchange'));

    expect(position(root).textContent).toBe('2 / 3');
    expect(position(root).getAttribute('aria-label')).toBe('Lesson 2 of 3');
    expect(fill(root).style.width).toBe('0%');
    expect(track(root).getAttribute('aria-valuenow')).toBe('0');
    expect(state(root).textContent).toBe('Not complete');
  });

  it('manual completion updates the state text without inventing exercises', () => {
    const { root } = mount([STABLE]);
    expect(state(root).textContent).toBe('Not complete');
    expect(state(root).dataset.complete).toBe('false');

    root.querySelector<HTMLButtonElement>("[data-test='page-complete']")!.click();

    expect(state(root).textContent).toBe('Complete');
    expect(state(root).dataset.complete).toBe('true');
    expect(state(root).textContent).not.toContain('Exercises');
  });

  it('an exercise page shows passed / total and follows a pass', async () => {
    const { root } = mount([EXERCISE]);
    expect(state(root).textContent).toBe('Exercises 0 / 1');
    expect(state(root).dataset.complete).toBe('false');

    root.querySelector<HTMLButtonElement>("[data-test='block-run']")!.click();
    await flushAsync();

    expect(state(root).textContent).toBe('Exercises 1 / 1');
    expect(state(root).dataset.complete).toBe('true');
  });
});
