// The handlers a page gives the module for one thing it may hear of.

import type { Registration } from '../../src/plugin/base.ts'

export class Listeners<T extends unknown[]> {
  #all: ((...args: T) => unknown)[] = []
  add(fn: (...args: T) => unknown): Registration {
    this.#all.push(fn)
    const dispose = () => {
      this.#all = this.#all.filter((f) => f !== fn)
    }
    return { dispose, [Symbol.dispose]: dispose }
  }
  get size(): number {
    return this.#all.length
  }
  /** Newest first. */
  newest(): ((...args: T) => unknown)[] {
    return this.#all.toReversed()
  }
  emit(...args: T): void {
    for (const fn of [...this.#all]) {
      try {
        fn(...args)
      } catch (e) {
        queueMicrotask(() => {
          throw e
        })
      }
    }
  }
}
