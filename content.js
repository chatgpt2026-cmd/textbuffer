// 避免重複注入
if (!window.__textBufferContentLoaded__) {
  window.__textBufferContentLoaded__ = true;

  let lastFocused = null;

  function isEditable(el) {
    if (!el) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return ['text','search','url','email','tel','password','number',''].includes(t);
    }
    if (el.isContentEditable) return true;
    return false;
  }

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (parseFloat(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    return true;
  }

  // 自動找頁面上最適合的輸入框
  function findBestInput() {
    // 1. 使用者最近點過的 (優先)
    if (lastFocused && document.contains(lastFocused) && isEditable(lastFocused) && isVisible(lastFocused)) {
      return lastFocused;
    }
    // 2. 目前 focus 的
    const active = document.activeElement;
    if (active && isEditable(active) && isVisible(active)) {
      return active;
    }

    // 3. 啟發式：找最大的可編輯元素
    const all = document.querySelectorAll('textarea, input, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]');
    const candidates = [];
    all.forEach(el => {
      if (!isEditable(el)) return;
      if (!isVisible(el)) return;
      const rect = el.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (area < 100) return;
      candidates.push({
        el,
        area,
        isMulti: el.tagName === 'TEXTAREA' || el.isContentEditable,
        inViewport: rect.bottom > 0 && rect.top < window.innerHeight,
        nearBottom: rect.top > window.innerHeight * 0.4
      });
    });

    if (!candidates.length) return null;

    candidates.sort((a, b) => {
      if (a.isMulti !== b.isMulti) return b.isMulti - a.isMulti;
      if (a.inViewport !== b.inViewport) return b.inViewport - a.inViewport;
      if (a.nearBottom !== b.nearBottom) return b.nearBottom - a.nearBottom;
      return b.area - a.area;
    });
    return candidates[0].el;
  }

  document.addEventListener('focusin', (e) => {
    if (isEditable(e.target)) lastFocused = e.target;
  }, true);

  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, value);
  }

  function replaceText(el, text) {
    if (!el || !document.contains(el)) return { ok: false, error: 'no_target' };
    el.focus();
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      try { el.setSelectionRange(0, el.value.length); } catch (e) {}
      let done = false;
      try { done = document.execCommand('insertText', false, text); } catch (e) {}
      if (!done) {
        setNativeValue(el, text);
        try { el.setSelectionRange(text.length, text.length); } catch (e) {}
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } else if (el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      let done = false;
      try { done = document.execCommand('insertText', false, text); } catch (e) {}
      if (!done) {
        el.textContent = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    return { ok: true };
  }

  function pressEnter(el) {
    if (!el || !document.contains(el)) return false;
    el.focus();
    const init = {
      key: 'Enter', code: 'Enter',
      keyCode: 13, which: 13,
      bubbles: true, cancelable: true, composed: true
    };
    try {
      const e1 = new KeyboardEvent('keydown', init);
      const e2 = new KeyboardEvent('keypress', init);
      const e3 = new KeyboardEvent('keyup', init);
      el.dispatchEvent(e1);
      el.dispatchEvent(e2);
      el.dispatchEvent(e3);
      return true;
    } catch (e) {
      return false;
    }
  }

  function trySubmitButton(near) {
    // 嘗試找附近的「送出」按鈕（適用 Enter 鍵失效的網站）
    const form = near.closest('form');
    if (form) {
      const btn = form.querySelector('button[type="submit"]:not([disabled]), input[type="submit"]:not([disabled])');
      if (btn) { btn.click(); return true; }
    }
    // 找祖先區塊內 aria-label 含 send/submit 的按鈕
    let container = near.parentElement;
    for (let i = 0; i < 5 && container; i++, container = container.parentElement) {
      const btns = container.querySelectorAll('button:not([disabled])');
      for (const b of btns) {
        const lab = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-testid') || '') + ' ' + b.textContent).toLowerCase();
        if (/send|submit|送出|傳送|提交/.test(lab)) {
          b.click();
          return true;
        }
      }
    }
    return false;
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.action === 'ping') {
      sendResponse({ ok: true });
      return;
    }
    if (msg.action === 'insert') {
      const target = findBestInput();
      if (!target) {
        // 不主動回應，讓其他 frame 有機會回應
        // 如果所有 frame 都找不到，sender 端會 timeout 變成 no_target
        return false;
      }
      const r = replaceText(target, msg.text);
      if (r.ok && msg.autoSubmit) {
        // 等 React/Vue 處理 state，再送 Enter
        setTimeout(() => {
          const enterOk = pressEnter(target);
          if (!enterOk) trySubmitButton(target);
        }, 120);
      }
      sendResponse(r);
      return;
    }
  });
}
