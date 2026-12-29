import { getSupabaseClient } from './supabase';
import { getDocumentScanWebUrl } from './documentScanService';

export interface AiAgentItem {
  id: string;
  handle: string;
  name: string;
  title: string;
  role_type: string;
  system_code: string;
  is_default: boolean;
  avatar_color: string;
  greeting?: string;
}

export interface AiChatSessionItem {
  id: string;
  title: string;
  model_used?: string | null;
  updated_at: string;
}

export interface AiChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  imageUri?: string;
  followUpSuggestions?: Array<{ label: string; prompt: string }>;
  structuredBlocks?: any[];
  agentName?: string;
  createdAt?: string;
}

async function getAccessToken(): Promise<string> {
  const supabase = await getSupabaseClient();
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  if (!token) {
    throw new Error('Phiên đăng nhập đã hết hạn hoặc đang ngoại tuyến. Vui lòng đăng nhập lại.');
  }
  return token;
}

export async function fetchAiAgents(systemCode: string): Promise<AiAgentItem[]> {
  try {
    const [webUrl, token] = await Promise.all([getDocumentScanWebUrl(), getAccessToken()]);
    const res = await fetch(
      `${webUrl}/api/ai/agents?systemCode=${encodeURIComponent(systemCode)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }
    );
    const data = await res.json();
    if (!res.ok) return [];
    return Array.isArray(data?.agents) ? data.agents : [];
  } catch {
    return [];
  }
}

export async function listAiChatSessions(userId: string): Promise<AiChatSessionItem[]> {
  try {
    const supabase = await getSupabaseClient();
    const { data } = await supabase
      .from('ai_chat_sessions')
      .select('id, title, model_used, updated_at')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(30);
    return (data || []) as AiChatSessionItem[];
  } catch {
    return [];
  }
}

export async function loadAiChatMessages(sessionId: string): Promise<AiChatMessageItem[]> {
  try {
    const supabase = await getSupabaseClient();
    const { data } = await supabase
      .from('ai_chat_messages')
      .select('id, role, content, created_at')
      .eq('session_id', sessionId)
      .order('created_at', { ascending: true })
      .limit(100);
    return (data || [])
      .filter((m: any) => m.role === 'user' || m.role === 'assistant')
      .map((m: any) => ({
        id: String(m.id),
        role: m.role,
        content: String(m.content || ''),
        createdAt: m.created_at,
      }));
  } catch {
    return [];
  }
}

export async function sendAiChatMessage(params: {
  systemCode: string;
  sessionId: string | null;
  agentId?: string | null;
  messages: Array<{ role: 'user' | 'assistant'; content: string; images?: string[] }>;
}): Promise<{
  reply: string;
  sessionId: string | null;
  agent?: AiAgentItem | null;
  structuredBlocks?: any[];
  followUpSuggestions?: Array<{ label: string; prompt: string }>;
  model?: string;
}> {
  const [webUrl, token] = await Promise.all([getDocumentScanWebUrl(), getAccessToken()]);
  const res = await fetch(`${webUrl}/api/ai/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      systemCode: params.systemCode,
      sessionId: params.sessionId,
      agentId: params.agentId || undefined,
      channel: 'internal',
      stream: false,
      persistSession: true,
      messages: params.messages,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Máy chủ AI trả về lỗi HTTP ${res.status}`);
  }

  return {
    reply: String(data?.reply || data?.content || ''),
    sessionId: data?.sessionId || params.sessionId,
    agent: data?.agent || null,
    structuredBlocks: Array.isArray(data?.structuredBlocks) ? data.structuredBlocks : [],
    followUpSuggestions: Array.isArray(data?.followUpSuggestions) ? data.followUpSuggestions : [],
    model: data?.model,
  };
}
