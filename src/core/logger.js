/**
 * @module src/core/logger
 * @layer Foundation (Layer 1)
 * @responsibility 统一错误类型（SecurityBlockError）、分级日志与用户通知分发（Shadow Toast 优先，回退酒馆 toastr）
 * @dependencies ./utils.js
 * @publicExports makeSecurityBlockError, isFatalSecurityFetchError, createNotifier
 */

import { escapeHtml } from './utils.js?v=1.2.19';

export function makeSecurityBlockError(msg) {
  const err = new Error(String(msg || '安全策略拦截'));
  err.name = 'SecurityBlockError';
  err.isSecurityBlock = true;
  return err;
}

export function isFatalSecurityFetchError(err) {
  if (!err || !err.message) return false;
  return err.isSecurityBlock === true || err.message === 'too_large';
}

export function createNotifier() {
  let shadowToastHandler = null;

  function setShadowToastHandler(fn) {
    shadowToastHandler = typeof fn === 'function' ? fn : null;
  }

  function notify(msg, type = 'info') {
    const safeType = ['info', 'success', 'warning', 'error'].includes(type) ? type : 'info';
    const text = String(msg ?? '');
    try {
      if (shadowToastHandler && shadowToastHandler(text, safeType)) {
        return;
      }
      const win = typeof globalThis !== 'undefined' ? globalThis.window : undefined;
      if (win && win.toastr && typeof win.toastr[safeType] === 'function') {
        win.toastr[safeType](escapeHtml(text), '🍎 苹果喵音乐盒', { timeOut: 2600, escapeHtml: true });
        return;
      }
    } catch (_) {
      // 忽略宿主通知组件异常，降级至控制台
    }
    if (safeType === 'error' || safeType === 'warning') {
      console.warn('[苹果喵音乐盒]', text);
    } else {
      console.log('[苹果喵音乐盒]', text);
    }
  }

  function warn(tag, err) {
    console.warn(`[苹果喵音乐盒] ${tag}:`, err);
  }

  return {
    notify,
    warn,
    setShadowToastHandler
  };
}
