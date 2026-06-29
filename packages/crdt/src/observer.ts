/** Generic observer callback invoked when a subject emits an event. */
export type Observer<T> = (event: T) => void;

/**
 * Typed Observer pattern subject managing subscriptions and notifications.
 */
export class Subject<T> {
  private observers = new Set<Observer<T>>();

  /** Subscribe an observer and return an idempotent unsubscribe handle. */
  subscribe(observer: Observer<T>): () => void {
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  /** Notify all active observers with the emitted payload. */
  notify(event: T): void {
    for (const observer of this.observers) {
      observer(event);
    }
  }

  /** Current subscriber count. */
  get listenerCount(): number {
    return this.observers.size;
  }

  /** Remove all observers during teardown. */
  clear(): void {
    this.observers.clear();
  }
}
