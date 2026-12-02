import { useState, useRef, useEffect, KeyboardEvent } from 'react';
import { Bot, Send, X, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import api from '@/lib/api';
import { useUILanguage } from '@/context/UILanguageContext';
import { useAuth } from '@/context/AuthContext';
import { getAvatarUrl } from '@/components/profile/ProfileModal';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { AgentSongListCard, SongItem } from './AgentSongListCard';

const BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:3001/api';

interface SongListData {
  type: 'song_list';
  songs: SongItem[];
  total: number;
}

interface AwaitingApprovalData {
  type: 'awaiting_approval';
  threadId: string;
  tool: string;
  args: Record<string, unknown>;
}

type StructuredData = SongListData | AwaitingApprovalData;

interface Message {
  role: 'user' | 'assistant';
  content: string;
  data?: StructuredData;
}

type AgentStreamEvent =
  | { type: 'token'; text: string }
  | { type: 'interrupt'; threadId: string; tool: string; args: Record<string, unknown> }
  | { type: 'done'; structuredData?: StructuredData; finalReply: string };

const MODELS = [
  { id: 'claude-haiku-4-5', label: 'Claude' },
  { id: 'gpt-4o-mini',      label: 'GPT-4o' },
] as const;

type ModelId = typeof MODELS[number]['id'];

const SUGGESTED_EN = [
  'Show my songs',
  'Create a song in G major',
  'What chords go with Am?',
];

const SUGGESTED_HE = [
  'הצג את השירים שלי',
  'צור שיר בסולם G',
  'אילו אקורדים מתאימים ל-Am?',
];

export function ChatWidget() {
  const { t, uiLang } = useUILanguage();
  const { user } = useAuth();

  // Agent is a permissioned feature. Enable per user via PATCH /api/admin/users/:id/agent
  if (!user?.agentEnabled) return null;

  const isRtl = uiLang === 'he';
  const displayName = user?.username || user?.email?.split('@')[0] || 'User';
  const avatarUrl = getAvatarUrl(user?.avatar, displayName);
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [model, setModel] = useState<ModelId>('claude-haiku-4-5');
  const [pendingApproval, setPendingApproval] = useState<AwaitingApprovalData | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const widgetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (isOpen && widgetRef.current && !widgetRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  const suggested = uiLang === 'he' ? SUGGESTED_HE : SUGGESTED_EN;

  useEffect(() => {
    if (isOpen) bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, loading, isOpen]);

  useEffect(() => {
    if (isOpen) setTimeout(() => textareaRef.current?.focus(), 100);
  }, [isOpen]);

  /**
   * Sends a new user message using the streaming endpoint.
   * Tokens appear in the assistant bubble as they arrive.
   * On stream end, the done event's finalReply replaces the streamed content
   * (applies output guardrail corrections if any) and attaches structured data.
   */
  async function sendMessage(text: string) {
    if (!text.trim() || loading) return;

    const userMsg: Message = { role: 'user', content: text.trim() };
    const updatedMessages = [...messages, userMsg];
    setMessages(updatedMessages);
    setInput('');
    setLoading(true);

    // Add an empty assistant message placeholder — tokens stream into it
    setMessages(prev => [...prev, { role: 'assistant', content: '' }]);

    try {
      const authToken =
        localStorage.getItem('auth_token') || sessionStorage.getItem('auth_token');

      const response = await fetch(`${BASE_URL}/agent/chat/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ messages: updatedMessages, lang: uiLang, model }),
      });

      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        // SSE events are separated by double newlines
        const parts = buffer.split('\n\n');
        buffer = parts.pop() ?? '';

        for (const part of parts) {
          if (!part.startsWith('data: ')) continue;
          try {
            const event = JSON.parse(part.slice(6)) as AgentStreamEvent;

            if (event.type === 'token') {
              setMessages(prev => {
                const updated = [...prev];
                updated[updated.length - 1] = {
                  ...updated[updated.length - 1],
                  content: updated[updated.length - 1].content + event.text,
                };
                return updated;
              });
            } else if (event.type === 'done') {
              // Replace streamed content with guardrail-checked final reply
              // and attach any structured data (song list card, etc.)
              setMessages(prev => {
                const updated = [...prev];
                updated[updated.length - 1] = {
                  ...updated[updated.length - 1],
                  content: event.finalReply,
                  data: event.structuredData,
                };
                return updated;
              });
            } else if (event.type === 'interrupt') {
              const approval: AwaitingApprovalData = {
                type: 'awaiting_approval',
                threadId: event.threadId,
                tool: event.tool,
                args: event.args,
              };
              setMessages(prev => {
                const updated = [...prev];
                updated[updated.length - 1] = {
                  ...updated[updated.length - 1],
                  data: approval,
                };
                return updated;
              });
              setPendingApproval(approval);
            }
          } catch {
            // Malformed SSE chunk — skip
          }
        }
      }
    } catch {
      toast.error(t.agentError);
      // Remove the empty assistant placeholder on hard failure
      setMessages(prev => prev.slice(0, -1));
    } finally {
      setLoading(false);
      setTimeout(() => textareaRef.current?.focus(), 50);
    }
  }

  /**
   * Resumes a paused graph after a HitL interrupt.
   * Uses the non-streaming endpoint — the resume response is a single short
   * confirmation message, so streaming provides no meaningful UX benefit here.
   */
  async function resume(confirmed: boolean) {
    if (!pendingApproval || loading) return;
    const approval = pendingApproval;
    setPendingApproval(null);
    setLoading(true);
    try {
      const { data } = await api.post<{ reply: string; data?: StructuredData }>(
        '/agent/chat',
        {
          messages,
          lang: uiLang,
          model,
          threadId: approval.threadId,
          resume: confirmed,
        },
      );
      setMessages(prev => [
        ...prev,
        { role: 'assistant', content: data.reply, data: data.data },
      ]);
    } catch {
      toast.error(t.agentError);
    } finally {
      setLoading(false);
      setTimeout(() => textareaRef.current?.focus(), 50);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage(input);
    }
  }

  return (
    <div ref={widgetRef} className="fixed bottom-6 left-6 z-50 flex flex-col items-start gap-3">
      {/* Popover — always rendered, animated in/out */}
      <div
        className={`w-80 sm:w-96 h-[480px] bg-card border border-border rounded-2xl shadow-2xl flex flex-col overflow-hidden transition-all duration-300 ease-out origin-bottom-left ${
          isOpen
            ? 'opacity-100 scale-100 translate-y-0 pointer-events-auto'
            : 'opacity-0 scale-95 translate-y-3 pointer-events-none select-none'
        }`}
      >
          {/* Header */}
          <div className="flex items-center justify-between px-4 py-3 border-b border-border flex-shrink-0">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 bg-amber-400 rounded-lg flex items-center justify-center">
                <Bot className="w-3.5 h-3.5 text-gray-900" />
              </div>
              <p className="text-sm font-semibold text-foreground">{t.agentTitle}</p>
            </div>
            <div className="flex items-center gap-2">
              {/* Model selector */}
              <div className="flex items-center bg-muted rounded-full p-0.5 gap-0.5">
                {MODELS.map(m => (
                  <button
                    key={m.id}
                    onClick={() => setModel(m.id)}
                    className={`text-[10px] font-medium px-2 py-0.5 rounded-full transition-colors ${
                      model === m.id
                        ? 'bg-amber-400 text-gray-900'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              {messages.length > 0 && (
                <button
                  onClick={() => { setMessages([]); setPendingApproval(null); }}
                  className="text-muted-foreground hover:text-foreground transition-colors p-1"
                  title="Clear chat"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                onClick={() => setIsOpen(false)}
                className="text-muted-foreground hover:text-foreground transition-colors p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto no-scrollbar p-3 space-y-3 min-h-0" dir={isRtl ? 'rtl' : 'ltr'}>
            {messages.length === 0 && !loading && (
              <div className="flex flex-col items-center justify-center h-full gap-3 text-center px-2">
                <p className="font-medium text-foreground text-sm">{t.agentEmpty}</p>
                <p className="text-xs text-muted-foreground">{t.agentEmptyDesc}</p>
                <div className="flex flex-wrap gap-1.5 justify-center">
                  {suggested.map(prompt => (
                    <button
                      key={prompt}
                      onClick={() => sendMessage(prompt)}
                      className="text-xs px-2.5 py-1 rounded-full border border-border hover:border-amber-400 hover:bg-amber-400/10 hover:text-amber-700 dark:hover:text-amber-400 transition-colors text-muted-foreground"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg, i) => (
              <div key={i} className={`flex gap-2 ${msg.role === 'user' ? 'flex-row-reverse' : 'flex-row'}`}>
                <div className="w-6 h-6 rounded-full flex-shrink-0 mt-0.5 overflow-hidden">
                  {msg.role === 'user'
                    ? <img src={avatarUrl} alt="avatar" className="w-full h-full object-cover" />
                    : <div className="w-full h-full bg-muted border border-border rounded-full flex items-center justify-center">
                        <Bot className="w-3 h-3 text-muted-foreground" />
                      </div>
                  }
                </div>
                <div className="flex flex-col gap-1.5 max-w-[80%]">
                  {msg.content && (
                    <div className={`rounded-xl px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap ${
                      msg.role === 'user'
                        ? 'bg-amber-400 text-gray-900 rounded-tr-sm'
                        : 'bg-muted text-foreground rounded-tl-sm'
                    }`}>
                      {msg.content}
                    </div>
                  )}
                  {msg.data?.type === 'song_list' && (
                    <AgentSongListCard songs={msg.data.songs} total={msg.data.total} />
                  )}
                  {msg.data?.type === 'awaiting_approval' && pendingApproval && (
                    <div className="flex gap-2 mt-1">
                      <button
                        onClick={() => resume(true)}
                        disabled={loading}
                        className="flex-1 text-xs font-semibold px-3 py-1.5 rounded-lg bg-red-500 hover:bg-red-600 text-white transition-colors disabled:opacity-50"
                      >
                        {uiLang === 'he' ? 'כן, מחק' : 'Yes, delete'}
                      </button>
                      <button
                        onClick={() => resume(false)}
                        disabled={loading}
                        className="flex-1 text-xs font-semibold px-3 py-1.5 rounded-lg bg-muted hover:bg-muted/80 text-foreground border border-border transition-colors disabled:opacity-50"
                      >
                        {uiLang === 'he' ? 'ביטול' : 'Cancel'}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}

            {loading && (
              <div className="flex gap-2">
                <div className="w-6 h-6 rounded-full bg-muted border border-border flex items-center justify-center flex-shrink-0">
                  <Bot className="w-3 h-3 text-muted-foreground" />
                </div>
                <div className="bg-muted rounded-xl rounded-tl-sm px-3 py-2.5 flex items-center gap-1">
                  <span className="w-1 h-1 bg-muted-foreground/50 rounded-full animate-bounce [animation-delay:-0.3s]" />
                  <span className="w-1 h-1 bg-muted-foreground/50 rounded-full animate-bounce [animation-delay:-0.15s]" />
                  <span className="w-1 h-1 bg-muted-foreground/50 rounded-full animate-bounce" />
                </div>
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          {/* Input */}
          <div className="px-3 pb-3 pt-2 border-t border-border flex-shrink-0" dir={isRtl ? 'rtl' : 'ltr'}>
            <div className="flex gap-2 items-end">
              <Textarea
                ref={textareaRef}
                value={input}
                onChange={e => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={t.agentShortPlaceholder}
                rows={1}
                className="resize-none !min-h-[36px] max-h-24 overflow-y-auto focus-visible:ring-amber-400 text-xs"
                disabled={loading || !!pendingApproval}
              />
              <Button
                onClick={() => sendMessage(input)}
                disabled={!input.trim() || loading || !!pendingApproval}
                size="sm"
                className="bg-amber-400 hover:bg-amber-500 text-gray-900 font-bold border-0 h-9 w-9 p-0 flex-shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
              </Button>
            </div>
          </div>
      </div>

      {/* Trigger button — icon-only on mobile/tablet, full pill on desktop */}
      <button
        onClick={() => setIsOpen(o => !o)}
        className="flex items-center justify-center gap-2 bg-amber-400 hover:bg-amber-500 text-gray-900 rounded-full shadow-lg transition-all hover:scale-105 active:scale-95 font-semibold text-sm
          w-11 h-11 p-0
          md:w-auto md:h-auto md:px-4 md:py-2.5"
      >
        {isOpen ? <X className="w-4 h-4 flex-shrink-0" /> : <Bot className="w-4 h-4 flex-shrink-0" />}
        <span className="hidden md:inline">{t.agentTitle}</span>
      </button>
    </div>
  );
}
