import { ComponentType, createElement, lazy } from 'react';

const failedLoads = new Set<() => void>();

/** Give every lazy component whose import failed a fresh attempt the next time it renders. */
export function resetFailedLazyLoads(): void {
  failedLoads.forEach(reset => reset());
  failedLoads.clear();
}

/**
 * `React.lazy` for a module with a named export. The result keeps the component's original props type.
 *
 * React caches a failed lazy load forever, so a failed component gets a fresh inner lazy component
 * when `resetFailedLazyLoads()` runs (error boundaries call it on "Try again"). Until then the
 * failure stays visible instead of retrying in a loop.
 */
export function lazyNamed<M extends Record<string, unknown>, K extends keyof M>(
  load: () => Promise<M>,
  name: K,
): M[K] {
  const create = () => lazy(() => load()
    .then(module => ({ default: module[name] as ComponentType<any> }))
    .catch(error => {
      failedLoads.add(() => {
        Inner = create();
      });
      throw error;
    }));
  let Inner = create();
  const Wrapper = (props: object) => createElement(Inner, props);
  Wrapper.displayName = `Lazy(${String(name)})`;
  return Wrapper as unknown as M[K];
}
