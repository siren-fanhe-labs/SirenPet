'use strict';

(() => {
  const host = window.settingsHost;
  const el = {
    banner: document.getElementById('first-run-banner'),
    pathHint: document.getElementById('config-path-hint'),
    presets: document.getElementById('api-presets'),
    baseUrl: document.getElementById('api-base-url'),
    model: document.getElementById('api-model'),
    apiKey: document.getElementById('api-key'),
    toggleKey: document.getElementById('btn-toggle-key'),
    testApi: document.getElementById('btn-test-api'),
    testStatus: document.getElementById('api-test-status'),
    userName: document.getElementById('user-name'),
    kwsEnabled: document.getElementById('kws-enabled'),
    kwsKeywords: document.getElementById('kws-keywords'),
    kwsWakeReply: document.getElementById('kws-wake-reply'),
    kwsExitReply: document.getElementById('kws-exit-reply'),
    openConfig: document.getElementById('btn-open-config'),
    save: document.getElementById('btn-save'),
    cancel: document.getElementById('btn-cancel'),
    close: document.getElementById('btn-close'),
  };

  function setStatus(text, kind = '') {
    el.testStatus.textContent = text || '';
    el.testStatus.className = kind ? `status-line ${kind}` : 'status-line';
  }

  function highlightPreset() {
    const curUrl = el.baseUrl.value.trim().replace(/\/+$/, '').toLowerCase();
    for (const btn of el.presets.querySelectorAll('.preset')) {
      const target = String(btn.dataset.url || '').trim().replace(/\/+$/, '').toLowerCase();
      btn.classList.toggle('active', !!curUrl && curUrl === target);
    }
  }

  function parseKeywordLines(raw) {
    return String(raw || '')
      .split(/[\r\n,，]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  async function init() {
    if (!host || !host.load) return;
    try {
      const data = await host.load();
      const cfg = (data && data.config) || {};
      const api = cfg.api || {};
      const roleplay = cfg.roleplay || {};
      const kws = cfg.kws || {};

      if (data && data.isFirstRun) {
        el.banner.classList.add('show');
      }
      if (data && data.configPath) {
        el.pathHint.textContent = `配置文件：${data.configPath}`;
      }

      el.baseUrl.value = api.baseUrl || 'https://api.deepseek.com';
      el.model.value = api.model || 'deepseek-chat';
      el.apiKey.value = api.apiKey || '';
      el.userName.value = roleplay.userName || '王子殿下';

      el.kwsEnabled.checked = kws.enabled !== false;
      const kwList = Array.isArray(kws.keywords) && kws.keywords.length ? kws.keywords : ['赛莲赛莲'];
      el.kwsKeywords.value = kwList.join('\n');
      el.kwsWakeReply.value = kws.wake_reply || '在的，王子殿下！';
      el.kwsExitReply.value = kws.exit_reply || '王子殿下再见，赛莲会想你的！';
      highlightPreset();
    } catch (err) {
      setStatus(`读取配置失败：${err.message || err}`, 'err');
    }
  }

  el.presets.addEventListener('click', (e) => {
    const btn = e.target.closest('.preset');
    if (!btn) return;
    if (btn.dataset.url) el.baseUrl.value = btn.dataset.url;
    if (btn.dataset.model) el.model.value = btn.dataset.model;
    highlightPreset();
    setStatus('');
  });

  el.baseUrl.addEventListener('input', highlightPreset);

  el.toggleKey.addEventListener('click', () => {
    const show = el.apiKey.type === 'password';
    el.apiKey.type = show ? 'text' : 'password';
    el.toggleKey.textContent = show ? '隐藏' : '显示';
  });

  el.testApi.addEventListener('click', async () => {
    if (!host || !host.testApi) return;
    const baseUrl = el.baseUrl.value.trim();
    const apiKey = el.apiKey.value.trim();
    const model = el.model.value.trim();
    if (!baseUrl) {
      setStatus('请先填写 Base URL', 'err');
      return;
    }
    el.testApi.disabled = true;
    setStatus('正在测试接口连通性…');
    try {
      const res = await host.testApi({ baseUrl, apiKey, model });
      if (res && res.ok) {
        setStatus(`✓ 连接成功（${res.latencyMs}ms，模型：${res.model || model || '默认'}）`, 'ok');
      } else {
        setStatus(`✗ 连接失败：${(res && res.error) || '未知错误'}`, 'err');
      }
    } catch (err) {
      setStatus(`✗ 测试异常：${err.message || err}`, 'err');
    } finally {
      el.testApi.disabled = false;
    }
  });

  el.save.addEventListener('click', async () => {
    if (!host || !host.save) return;
    const keywords = parseKeywordLines(el.kwsKeywords.value);
    const patch = {
      api: {
        baseUrl: el.baseUrl.value.trim(),
        apiKey: el.apiKey.value.trim(),
        model: el.model.value.trim(),
      },
      roleplay: {
        userName: el.userName.value.trim() || '王子殿下',
      },
      kws: {
        enabled: !!el.kwsEnabled.checked,
        keywords: keywords.length ? keywords : ['赛莲赛莲'],
        wake_reply: el.kwsWakeReply.value.trim() || '在的，王子殿下！',
        exit_reply: el.kwsExitReply.value.trim() || '王子殿下再见，赛莲会想你的！',
      },
    };

    el.save.disabled = true;
    try {
      const res = await host.save(patch);
      if (res && res.ok) {
        setStatus('✓ 已保存并立即生效！', 'ok');
        setTimeout(() => host.close(), 280);
      } else {
        setStatus(`保存失败：${(res && res.error) || '未知错误'}`, 'err');
      }
    } catch (err) {
      setStatus(`保存失败：${err.message || err}`, 'err');
    } finally {
      el.save.disabled = false;
    }
  });

  el.openConfig.addEventListener('click', () => {
    if (host && host.openConfigFile) host.openConfigFile();
  });

  const closeWin = () => {
    if (host && host.close) host.close();
  };
  el.cancel.addEventListener('click', closeWin);
  el.close.addEventListener('click', closeWin);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeWin();
  });

  init();
})();
