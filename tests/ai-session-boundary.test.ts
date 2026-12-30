import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('signing out and into another account clears visible AI chat without deleting saved conversations', async () => {
  const source = await readFile(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
  const resetStart = source.indexOf('function resetAiConversationForSession()');
  const resetEnd = source.indexOf('function startNewConversation()', resetStart);
  const loadStart = source.indexOf('function loadAiConversationLocally()');
  const loadEnd = source.indexOf('function syncAiViewportHeight()', loadStart);
  assert.ok(resetStart >= 0 && resetEnd > resetStart && loadStart >= 0 && loadEnd > loadStart);
  const messages: any = { innerHTML: 'Private account A chat', querySelectorAll: () => [] };
  const input = { value: 'Private draft' };
  const records = new Map<string, string>([
    ['dosebuddy_ai_chat_1', JSON.stringify({ conversationId: 'a', history: [{ role: 'user', content: 'A private question' }], html: 'Private account A chat' })],
    ['dosebuddy_ai_chat_2', JSON.stringify({ conversationId: 'b', history: [{ role: 'user', content: 'B question' }], html: 'Account B chat' })]
  ]);
  const context: any = {
    currentUser: { id: 1 }, aiConversationState: { isProcessing: true, conversationId: 'a', state: {}, history: [{ role: 'user', content: 'A private question' }] },
    activeQuestionOptions: {}, AI_CHAT_WELCOME_HTML: 'Welcome',
    document: { getElementById: (id: string) => id === 'ai-chat-messages' ? messages : id === 'ai-chat-input' ? input : null },
    localStorage: { getItem: (key: string) => records.get(key) || null },
    getAiStorageKey: () => `dosebuddy_ai_chat_${context.currentUser?.id || 'guest'}`,
    hideChatThinking() {}, wireStarterPrompts() {}, updateSendButton() {}, scrollChatToBottom() {}
  };
  runInNewContext(`let aiConversationGeneration = 0; ${source.slice(resetStart, resetEnd)} ${source.slice(loadStart, loadEnd)}
    globalThis.reset = resetAiConversationForSession; globalThis.load = loadAiConversationLocally;
    globalThis.generation = () => aiConversationGeneration;`, context);
  const oldGeneration = context.generation();
  context.currentUser = null;
  context.reset();
  assert.equal(messages.innerHTML, 'Welcome');
  assert.equal(input.value, '');
  assert.equal(context.aiConversationState.history.length, 0);
  assert.notEqual(context.generation(), oldGeneration, 'an old pending reply is invalidated');
  context.currentUser = { id: 2 };
  context.reset();
  assert.equal(context.load(), true);
  assert.equal(messages.innerHTML, 'Account B chat');
  assert.equal(context.aiConversationState.history[0].content, 'B question');
  assert.ok(records.has('dosebuddy_ai_chat_1'), 'account A conversation remains stored for account A');
});

test('a delayed AI reply cannot appear in a different signed-in session', async () => {
  const source = await readFile(new URL('../DoseBuddy_frontend/app.js', import.meta.url), 'utf8');
  const sendStart = source.indexOf('async function sendChatMessage(');
  const sendEnd = source.indexOf('function handleAiResponse(', sendStart);
  const resetStart = source.indexOf('function resetAiConversationForSession()');
  const resetEnd = source.indexOf('function startNewConversation()', resetStart);
  const messages: any = { innerHTML: '', querySelector: () => null };
  const input: any = { value: 'Private question', dispatchEvent() {} };
  let finish!: (value: unknown) => void;
  let began!: () => void;
  const requestStarted = new Promise<void>(resolve => { began = resolve; });
  const added: string[] = [];
  const context: any = {
    currentUser: { id: 1 }, API_BASE: '/api', AI_CHAT_WELCOME_HTML: 'Welcome',
    aiConversationState: { isProcessing: false, conversationId: null, state: {}, history: [] },
    activeQuestionOptions: null,
    document: { getElementById: (id: string) => id === 'ai-chat-messages' ? messages : id === 'ai-chat-input' ? input : null },
    updateSendButton() {}, syncChatInputHeight() {}, addChatMessage: (_role: string, message: string) => added.push(message),
    saveAiConversationLocally() {}, showChatThinking() {}, hideChatThinking() {}, wireStarterPrompts() {},
    availableEmergencyLocation: async () => null, setTimeout() {},
    authFetch: () => { began(); return new Promise(resolve => { finish = resolve; }); },
    handleAiResponse: (data: any) => added.push(data.message), addRetryButton() {}, console
  };
  runInNewContext(`let aiConversationGeneration = 0;
    ${source.slice(resetStart, resetEnd)} ${source.slice(sendStart, sendEnd)}
    globalThis.send = sendChatMessage; globalThis.reset = resetAiConversationForSession;`, context);
  const sending = context.send();
  await requestStarted;
  context.currentUser = { id: 2 };
  context.reset();
  finish({ ok: true, json: async () => ({ success: true, message: 'Private answer for account A' }) });
  await sending;
  assert.equal(messages.innerHTML, 'Welcome');
  assert.deepEqual(added, ['Private question']);
  assert.equal(context.aiConversationState.history.length, 0);
});
