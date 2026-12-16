/**
 * @module src/core/event-bus
 * @layer Foundation (Layer 1)
 * @responsibility 统一事件总线，提供跨模块低耦合消息发布/订阅、异常隔离与一键全量清空
 * @dependencies (none)
 * @publicExports createEventBus
 */

export function createEventBus() {
  const listeners = new Map();
  let disposed = false;

  function on(eventName, handler) {
    if (disposed || typeof eventName !== 'string' || typeof handler !== 'function') {
      return () => {};
    }
    let set = listeners.get(eventName);
    if (!set) {
      set = new Set();
      listeners.set(eventName, set);
    }
    set.add(handler);
    return function off() {
      const cur = listeners.get(eventName);
      if (cur) {
        cur.delete(handler);
        if (cur.size === 0) listeners.delete(eventName);
      }
    };
  }

  function once(eventName, handler) {
    if (typeof handler !== 'function') return () => {};
    const off = on(eventName, (payload) => {
      off();
      handler(payload);
    });
    return off;
  }

  function emit(eventName, payload) {
    if (disposed) return;
    const set = listeners.get(eventName);
    if (!set || set.size === 0) return;
    // 复制快照迭代，防止监听器内部解绑导致迭代跳过
    const snapshot = Array.from(set);
    for (let i = 0; i < snapshot.length; i++) {
      try {
        snapshot[i](payload);
      } catch (err) {
        console.error(`[苹果喵音乐盒] EventBus handler error on "${eventName}":`, err);
      }
    }
  }

  function listenerCount(eventName) {
    if (eventName) {
      const s = listeners.get(eventName);
      return s ? s.size : 0;
    }
    let total = 0;
    for (const s of listeners.values()) total += s.size;
    return total;
  }

  function clear() {
    disposed = true;
    listeners.clear();
  }

  return { on, once, emit, listenerCount, clear };
}
