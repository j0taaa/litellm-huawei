import { useEffect, useMemo, useRef, useState } from "react";
import { Eye, EyeOff, ImagePlus, MessageSquare, Send, Trash2, X } from "lucide-react";
import type { ApiKeyListRow, ModelInfo } from "../../shared/types";
import { api, messageFor, useKeys, useResource } from "../api";
import { EmptyState, Header, Pagination, ResourceError } from "../components";
import { keyIdentifier, normalizeKeyRow } from "../form-state";
import type { TestChatMessage, TestImageAttachment } from "../types";
import { chatResponseText } from "../utils";

const testPageStorageKey = "huawei-litellm-ui:test-page-state";

type TestPageStoredState = {
  selectedKey: string;
  model: string;
  prompt: string;
  images: TestImageAttachment[];
  messages: TestChatMessage[];
};

export function TestPage({ accountId, isAdmin }: { accountId: string; isAdmin: boolean }) {
  const storageKey = `${testPageStorageKey}:${encodeURIComponent(accountId)}`;
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const keysResource = useKeys(page, search);
  const modelsResource = useResource<{ data?: ModelInfo[] }>(isAdmin ? "/api/models" : "/api/test/models");
  const keys = useMemo(() => keysResource.data?.keys || keysResource.data?.data || [], [keysResource.data]);
  const models = useMemo(() => modelsResource.data?.data || [], [modelsResource.data]);
  const initialState = useMemo(() => loadStoredTestPageState(storageKey), [storageKey]);
  const [selectedKey, setSelectedKey] = useState(initialState.selectedKey);
  const [selectedRow, setSelectedRow] = useState<ApiKeyListRow>();
  const [apiKey, setApiKey] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [model, setModel] = useState(initialState.model);
  const [prompt, setPrompt] = useState(initialState.prompt);
  const [images, setImages] = useState<TestImageAttachment[]>(initialState.images);
  const [messages, setMessages] = useState<TestChatMessage[]>(initialState.messages);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const transcript = useRef<HTMLDivElement>(null);
  const selectedKeyRow = keys.find((key) => keyIdentifier(key) === selectedKey) ?? selectedRow;
  const allowedModelNames = selectedKeyRow ? normalizeKeyRow(selectedKeyRow).models || [] : [];
  const allowedModels = allowedModelNames.length && !allowedModelNames.some((name) => name === "*" || name === "all-proxy-models")
    ? models.filter((item) => allowedModelNames.includes(item.model_name)) : models;

  useEffect(() => {
    if (!selectedKey && keys[0]) {
      setSelectedKey(keyIdentifier(keys[0]));
      setSelectedRow(keys[0]);
    }
  }, [keys, selectedKey]);

  useEffect(() => {
    if (modelsResource.loading || !modelsResource.data) return;
    if (!allowedModels.length) {
      if (model && models.length) setModel("");
      return;
    }
    if (!model || !allowedModels.some((item) => item.model_name === model)) {
      setModel(allowedModels[0].model_name);
    }
  }, [allowedModels, model, models.length, modelsResource.data, modelsResource.loading]);

  useEffect(() => {
    saveStoredTestPageState(storageKey, { selectedKey, model, prompt, images, messages });
  }, [images, messages, model, prompt, selectedKey, storageKey]);

  useEffect(() => {
    if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [messages, error]);

  function selectKey(value: string) {
    setSelectedKey(value);
    setSelectedRow(keys.find((key) => keyIdentifier(key) === value));
    setApiKey("");
    setRevealed(false);
  }

  async function attachImages(files: FileList | null) {
    if (!files?.length) return;
    const selected = Array.from(files).filter((file) => file.type.startsWith("image/"));
    try {
      const attachments = await Promise.all(selected.map(async (file) => ({
        id: `${file.name}-${file.size}-${crypto.randomUUID()}`,
        name: file.name,
        dataUrl: await fileToDataUrl(file)
      })));
      setImages((current) => [...current, ...attachments]);
    } catch (failure) {
      setError(messageFor(failure));
    }
  }

  function removeImage(id: string) {
    setImages((current) => current.filter((image) => image.id !== id));
  }

  async function sendPrompt(event: React.FormEvent) {
    event.preventDefault();
    await submitPrompt();
  }

  async function submitPrompt() {
    const content = prompt.trim();
    if (sending || (!content && !images.length) || !apiKey || !model) return;
    const nextMessages: TestChatMessage[] = [...messages, {
      role: "user", content, images: images.length ? images : undefined
    }];
    setMessages(nextMessages);
    setPrompt("");
    setImages([]);
    setSending(true);
    setError("");
    try {
      const requestMessages = nextMessages.map(({ role, content: text, images: attached }) => ({
        role,
        content: attached?.length ? [
          ...(text ? [{ type: "text", text }] : []),
          ...attached.map((image) => ({ type: "image_url", image_url: { url: image.dataUrl } }))
        ] : text
      }));
      const result = await api<Record<string, unknown>>("/api/test/chat", {
        method: "POST",
        body: {
          api_key: apiKey,
          model,
          messages: requestMessages
        }
      });
      setMessages([...nextMessages, { role: "assistant", content: chatResponseText(result) }]);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Request failed";
      setError(message);
      setMessages(messages);
      setPrompt(content);
      setImages(images);
    } finally {
      setSending(false);
    }
  }

  function handlePromptKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    if (!sending) void submitPrompt();
  }

  function clearChatHistory() {
    setMessages([]);
    setError("");
  }

  return (
    <section>
      <Header
        icon={<MessageSquare size={22} />}
        title="Test"
        tone="green"
        action={<button className="secondary" onClick={clearChatHistory} disabled={sending || (!messages.length && !error)}><Trash2 size={16} /> Clear chat</button>}
      />
      <div className="test-shell">
        <div className="test-controls">
          <div className="test-key-picker">
            <div className="test-field">
              <label htmlFor="test-key-search">Search keys</label>
              <input id="test-key-search" type="search" value={search}
                onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
            </div>
            <div className="test-field">
              <label htmlFor="test-selected-key">API key</label>
              <select id="test-selected-key" value={selectedKey} onChange={(event) => selectKey(event.target.value)} disabled={keysResource.loading}>
                <option value="">{keysResource.loading ? "Loading keys" : "Select key"}</option>
                {selectedKey && !keys.some((key) => keyIdentifier(key) === selectedKey) &&
                  <option value={selectedKey}>{selectedRow ? normalizeKeyRow(selectedRow).key_alias || "Selected key" : "Selected key"}</option>}
                {keys.map((rawKey) => {
                  const row = normalizeKeyRow(rawKey);
                  const id = keyIdentifier(rawKey);
                  return id ? <option key={id} value={id}>{row.key_alias || row.key_name || id}</option> : null;
                })}
              </select>
            </div>
            {(keysResource.data?.total_pages ?? 1) > 1 &&
              <Pagination page={page} pages={keysResource.data!.total_pages!} onPage={setPage} />}
          </div>
          <div className="test-field">
            <label htmlFor="test-model">Model</label>
            <select id="test-model" value={model} onChange={(event) => setModel(event.target.value)} disabled={modelsResource.loading}>
              <option value="">{modelsResource.loading ? "Loading models" : "Select model"}</option>
              {allowedModels.map((item) => <option key={item.model_name} value={item.model_name}>{item.model_name}</option>)}
            </select>
          </div>
          <div className="test-field test-bearer-key">
            <label htmlFor="test-bearer-key">Bearer API key</label>
            <div className="test-bearer-input">
              <input id="test-bearer-key" type={revealed ? "text" : "password"} autoComplete="off" value={apiKey}
                aria-describedby="test-bearer-help"
                onChange={(event) => setApiKey(event.target.value)} placeholder="Paste the full sk-... key" />
              <button type="button" className="test-key-visibility" aria-label={revealed ? "Hide key" : "Reveal key"}
                aria-controls="test-bearer-key" onClick={() => setRevealed(!revealed)}>
                {revealed ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
              </button>
            </div>
            <p id="test-bearer-help" className="test-field-note">
              LiteLLM shows the full key only when you create it. Paste it here to send test requests with that key.
            </p>
          </div>
        </div>
        {keysResource.error && <ResourceError error={keysResource.error} retry={keysResource.reload} />}
        {modelsResource.error && <ResourceError error={modelsResource.error} retry={modelsResource.reload} />}
        <div ref={transcript} className="chat-window" aria-label="Chat transcript">
          {messages.length ? messages.map((message, index) => (
            <div className={`chat-message ${message.role}`} key={index}>
              <span>{message.role}</span>
              <p>{message.content || "Image-only prompt"}</p>
              {message.images?.length ? <small>{message.images.length} image{message.images.length === 1 ? "" : "s"} attached</small> : null}
            </div>
          )) : <EmptyState text="No test messages yet" />}
        </div>
        {error ? <div className="error">{error}</div> : null}
        <form className="chat-composer" onSubmit={sendPrompt}>
          <div className="composer-main">
            <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} onKeyDown={handlePromptKeyDown} placeholder="Send a test prompt" />
            {images.length ? (
              <div className="image-attachments">
                {images.map((image) => (
                  <div className="image-chip" key={image.id}>
                    <img src={image.dataUrl} alt={image.name} />
                    <span>{image.name}</span>
                    <button type="button" className="icon" aria-label="Remove image" onClick={() => removeImage(image.id)}><X size={14} /></button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
          <div className="composer-actions">
            <label className="secondary image-upload">
              <ImagePlus size={16} /> Images
              <input type="file" accept="image/*" multiple onChange={(event) => { void attachImages(event.target.files); event.target.value = ""; }} />
            </label>
            <button className="primary" disabled={sending || (!prompt.trim() && !images.length) || !apiKey || !model}><Send size={16} /> {sending ? "Sending" : "Send"}</button>
          </div>
        </form>
      </div>
    </section>
  );
}

function loadStoredTestPageState(storageKey: string): TestPageStoredState {
  const fallback: TestPageStoredState = { selectedKey: "", model: "", prompt: "", images: [], messages: [] };
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<TestPageStoredState>;
    return {
      selectedKey: typeof parsed.selectedKey === "string" ? parsed.selectedKey : "",
      model: typeof parsed.model === "string" ? parsed.model : "",
      prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
      images: Array.isArray(parsed.images) ? parsed.images.filter(isTestImageAttachment) : [],
      messages: Array.isArray(parsed.messages) ? parsed.messages.filter(isTestChatMessage) : []
    };
  } catch {
    return fallback;
  }
}

function saveStoredTestPageState(storageKey: string, state: TestPageStoredState) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    // Large image attachments can exceed browser storage quotas; the current in-memory state still works.
  }
}

function isTestImageAttachment(value: unknown): value is TestImageAttachment {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.id === "string" && typeof candidate.name === "string" && typeof candidate.dataUrl === "string";
}

function isTestChatMessage(value: unknown): value is TestChatMessage {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return ["user", "assistant", "system"].includes(String(candidate.role)) && typeof candidate.content === "string" &&
    (candidate.images === undefined || Array.isArray(candidate.images) && candidate.images.every(isTestImageAttachment));
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Failed to read image"));
    reader.readAsDataURL(file);
  });
}
