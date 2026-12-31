<script lang="ts">
  import { onDestroy } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { aiStatus, aiError } from '$lib/inlineAI';

  let enabled = $state(false), baseUrl = $state(''), model = $state(''), apiKey = $state('');
  let message = $state(''), busy = $state(false), testing = $state('');
  let dirty = $state(false);
  const saved = $derived($aiStatus?.hasKey && baseUrl.trim().replace(/\/+$/, '') === $aiStatus.baseUrl);
  $effect(() => {
    if (dirty || !$aiStatus) return;
    ({ enabled, baseUrl, model } = $aiStatus);
  });

  function cancelTest() {
    if (testing) void invoke('ai_cancel', { requestId: testing }).catch(() => {});
  }
  onDestroy(cancelTest);

  async function submit(command: 'ai_configure' | 'ai_test' | 'ai_clear') {
    if (busy) return;
    busy = true;
    message = '';
    const test = command === 'ai_test';
    if (test) testing = crypto.randomUUID();
    try {
      const settings = { enabled, baseUrl, model, apiKey };
      await invoke(command, command === 'ai_clear' ? {} : { settings, requestId: testing });
      if (!test) { apiKey = ''; dirty = false; }
      message = test ? '连接成功' : command === 'ai_clear' ? '已清除本机配置和密钥' : '已保存';
    } catch (e) { message = aiError(e); }
    finally { busy = false; testing = ''; }
  }
</script>

<details>
  <summary>内联 AI 动作（可选，默认关闭）</summary>
  <p>仅在手动执行动作时发送当前便签正文。测试只发送固定短消息。密钥保存在系统钥匙串或凭据管理器，配置和密钥均不进入备份。</p>
  <fieldset disabled={busy} oninput={() => { dirty = true; message = ''; }}>
    <label class="switch">启用内联 AI 动作<input type="checkbox" role="switch" bind:checked={enabled} /></label>
    <label>API Base URL<input type="url" placeholder="https://api.openai.com/v1" spellcheck="false" bind:value={baseUrl} oninput={() => apiKey = ''} /></label>
    <label>Model<input type="text" placeholder="模型 ID" spellcheck="false" bind:value={model} /></label>
    <label>API Key{saved ? ' · 已保存在本机' : ''}<input type="password" autocomplete="new-password" placeholder={saved ? '留空沿用已保存的密钥' : '本机服务可留空'} bind:value={apiKey} /></label>
    <small>填写包含版本路径的基础地址，应用会添加 /chat/completions。更换地址后请重新填写密钥。</small>
    <div>
      <button class="primary" onclick={() => submit('ai_configure')}>保存</button>
      <button onclick={() => submit('ai_test')}>测试连接</button>
      <button onclick={() => submit('ai_clear')}>清除配置</button>
    </div>
  </fieldset>
  {#if testing}<button onclick={cancelTest}>正在测试连接 · 取消</button>{/if}
  {#if message}<p role="status">{message}</p>{/if}
</details>

<style>
  details { border-bottom: 1px solid var(--hairline); padding: 12px 0; font-size: 13px; }
  summary { cursor: pointer; font-weight: 600; }
  p, small { color: var(--muted); font-size: 12px; line-height: 1.6; }
  fieldset, label { display: grid; gap: 6px; border: 0; padding: 0; margin: 0; min-width: 0; }
  fieldset { gap: 10px; }
  .switch, div { display: flex; align-items: center; gap: 6px; }
  .switch { justify-content: space-between; }
  input:not([type=checkbox]), button { min-width: 0; border: 1px solid var(--border); color: var(--text); background: var(--surface-raised); font: inherit; border-radius: var(--px-radius); padding: 5px 8px; }
  button { cursor: pointer; font-size: 12px; }
  button:hover, .primary { background: var(--accent-soft); color: var(--accent); }
  button:disabled { opacity: .55; }
</style>
