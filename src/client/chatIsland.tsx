import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";

interface PendingActionItem {
  actionId: string;
  sessionId: string;
  expectedRevision: number;
  actionType: string;
  payloadHash: string;
  previewSummary: string;
  status: string;
}

interface ReconSummaryContext {
  workspaceId: string;
  sessionId: string;
  revision: number;
  vendorName: string;
  currency: string;
  cutoffDate: string;
  targetGapFormatted: string;
  unexplainedFormatted: string;
  unmatchedCount: number;
  starterPrompts: string[];
  onSessionUpdated: (payload: Record<string, unknown>) => void;
  onRevisionDetected: (sessionId: string, revision: number) => void;
}

interface ReconAgentState {
  workspaceId: string;
  sessionId: string;
  vendorName: string;
  currency: string;
  cutoffDate: string;
  revision: number;
  unexplainedDiffCents: number;
  unmatchedCount: number;
  lastMutatedAt: string;
}

const TOOL_LABELS: Record<string, string> = {
  get_reconciliation_state: "Inspecting balance proof & exceptions",
  propose_manual_match: "Preparing manual match proposal",
  propose_approve_variance: "Preparing variance approval proposal",
  propose_exclude_item: "Preparing exclusion / dispute proposal",
  propose_approve_bill_or_credit: "Preparing ERP posting authorization",
  propose_save_vendor_rule: "Preparing vendor policy proposal",
  propose_undo_override: "Preparing override reversal proposal",
};

function renderInlineMarkdown(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\((https:\/\/[^\s)]+|mailto:[^\s)]+)\))/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  let seq = 0;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > lastIdx) {
      nodes.push(text.slice(lastIdx, m.index));
    }
    const tok = m[0];
    if (tok.startsWith("**") && tok.endsWith("**")) {
      nodes.push(<strong key={`${keyPrefix}-b-${seq++}`}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith("`") && tok.endsWith("`")) {
      nodes.push(
        <code
          key={`${keyPrefix}-c-${seq++}`}
          style={{
            fontFamily: "var(--mono)",
            fontSize: "0.84em",
            background: "#efe9dc",
            padding: "0.08rem 0.3rem",
            borderRadius: "4px",
          }}
        >
          {tok.slice(1, -1)}
        </code>
      );
    } else {
      const linkMatch = tok.match(/^\[([^\]]+)\]\((https:\/\/[^\s)]+|mailto:[^\s)]+)\)$/);
      if (linkMatch) {
        nodes.push(
          <a
            key={`${keyPrefix}-a-${seq++}`}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: "#0f5327", textDecoration: "underline" }}
          >
            {linkMatch[1]}
          </a>
        );
      } else {
        nodes.push(tok);
      }
    }
    lastIdx = tokenRe.lastIndex;
  }
  if (lastIdx < text.length) nodes.push(text.slice(lastIdx));
  return nodes;
}

function SafeMarkdown({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  let listItems: string[] = [];

  const flushList = (idx: number) => {
    if (listItems.length === 0) return;
    blocks.push(
      <ul key={`ul-${idx}`} style={{ margin: "0.35rem 0", paddingInlineStart: "1.2rem" }}>
        {listItems.map((item, i) => (
          <li key={i} style={{ marginBlockEnd: "0.2rem" }}>
            {renderInlineMarkdown(item, `li-${idx}-${i}`)}
          </li>
        ))}
      </ul>
    );
    listItems = [];
  };

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line) {
      flushList(idx);
      return;
    }
    if (/^(?:[-*•])\s+/.test(line)) {
      listItems.push(line.replace(/^(?:[-*•])\s+/, ""));
      return;
    }
    flushList(idx);
    blocks.push(
      <p key={`p-${idx}`} style={{ margin: "0.28rem 0" }}>
        {renderInlineMarkdown(line, `p-${idx}`)}
      </p>
    );
  });
  flushList(lines.length);
  return <>{blocks}</>;
}

function PendingActionCard({
  action,
  workspaceId,
  onConfirmed,
  onCancelled,
}: {
  action: PendingActionItem;
  workspaceId: string;
  onConfirmed: (data: Record<string, unknown>) => void;
  onCancelled: (actionId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<"PENDING" | "CONFIRMED" | "CANCELLED" | "ERROR">(
    action.status === "CONFIRMED" ? "CONFIRMED" : action.status === "CANCELLED" ? "CANCELLED" : "PENDING"
  );
  const [errorMsg, setErrorMsg] = useState("");

  async function handleConfirm() {
    setBusy(true);
    setErrorMsg("");
    try {
      const resp = await fetch(
        `/api/v1/sessions/${encodeURIComponent(action.sessionId)}/actions/${encodeURIComponent(action.actionId)}/confirm`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Workspace-Id": workspaceId,
          },
          credentials: "same-origin",
          body: JSON.stringify({
            expectedRevision: action.expectedRevision,
            payloadHash: action.payloadHash,
            idempotencyKey: `confirm:${action.actionId}`,
          }),
        }
      );
      const data = (await resp.json()) as Record<string, unknown>;
      if (!resp.ok || !data.ok) {
        setStatus("ERROR");
        setErrorMsg(String(data.error || "Could not confirm action."));
        return;
      }
      setStatus("CONFIRMED");
      onConfirmed(data);
    } catch {
      setStatus("ERROR");
      setErrorMsg("Network error confirming action.");
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel() {
    setBusy(true);
    try {
      await fetch(
        `/api/v1/sessions/${encodeURIComponent(action.sessionId)}/actions/${encodeURIComponent(action.actionId)}/cancel`,
        {
          method: "POST",
          headers: { "X-Workspace-Id": workspaceId },
          credentials: "same-origin",
        }
      );
      setStatus("CANCELLED");
      onCancelled(action.actionId);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      data-pending-action-card={action.actionId}
      style={{
        marginTop: "0.55rem",
        padding: "0.7rem 0.85rem",
        borderRadius: "8px",
        border: status === "CONFIRMED" ? "1px solid #a7dcb9" : "1px solid #e7c98f",
        background: status === "CONFIRMED" ? "#e7f6ec" : "#fff4db",
        fontSize: "0.82rem",
      }}
    >
      <div style={{ fontWeight: 700, marginBottom: "0.25rem", color: "#141920" }}>
        {status === "CONFIRMED"
          ? "Confirmed & Applied to Ledger"
          : status === "CANCELLED"
            ? "Proposal Cancelled"
            : "Confirm Proposed Ledger Action"}
      </div>
      <div style={{ color: "#141920", marginBottom: "0.5rem" }}>{action.previewSummary}</div>
      {errorMsg && (
        <div role="alert" style={{ color: "#b42318", marginBottom: "0.4rem", fontWeight: 600 }}>
          {errorMsg}
        </div>
      )}
      {status === "PENDING" && (
        <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={busy}
            onClick={handleConfirm}
            style={{
              padding: "0.4rem 0.75rem",
              borderRadius: "6px",
              border: "none",
              background: "#0f5327",
              color: "#ffffff",
              fontWeight: 700,
              cursor: "pointer",
              fontSize: "0.8rem",
            }}
          >
            {busy ? "Applying…" : "Confirm & Apply"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={handleCancel}
            style={{
              padding: "0.4rem 0.75rem",
              borderRadius: "6px",
              border: "1px solid #b6ab96",
              background: "#ffffff",
              color: "#141920",
              fontWeight: 600,
              cursor: "pointer",
              fontSize: "0.8rem",
            }}
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

function ReconChatApp({ ctx }: { ctx: ReconSummaryContext }) {
  const [inputValue, setInputValue] = useState("");
  const [dismissedActions, setDismissedActions] = useState<Set<string>>(new Set());
  const [connStatus, setConnStatus] = useState<"connecting" | "connected" | "offline">("connecting");
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const localRevRef = useRef(ctx.revision);
  localRevRef.current = ctx.revision;

  const agentName = `ws--${ctx.workspaceId}--sess--${ctx.sessionId}`;

  const agent = useAgent<ReconAgentState>({
    agent: "recon-agent",
    name: agentName,
    onOpen: () => {
      setConnStatus("connected");
      ctx.onRevisionDetected(ctx.sessionId, localRevRef.current);
    },
    onClose: () => setConnStatus("offline"),
    onStateUpdate: (state) => {
      if (state && state.sessionId === ctx.sessionId && state.revision > localRevRef.current) {
        ctx.onRevisionDetected(state.sessionId, state.revision);
      }
    },
  });

  const { messages, sendMessage, status, stop, clearHistory } = useAgentChat({
    agent,
  });

  const isBusy = status === "submitted" || status === "streaming";

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, status]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = inputValue.trim();
    if (!trimmed || isBusy) return;
    setInputValue("");
    await sendMessage({ text: trimmed });
  };

  const handleChipClick = async (prompt: string) => {
    if (isBusy) return;
    await sendMessage({ text: prompt });
  };

  const starterChips = useMemo(() => ctx.starterPrompts.slice(0, 3), [ctx.starterPrompts]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.65rem" }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.5rem",
          padding: "0.5rem 0.75rem",
          borderRadius: "8px",
          background: "#efe9dc",
          border: "1px solid #d8cfbe",
          fontSize: "0.78rem",
          fontFamily: "var(--mono)",
        }}
      >
        <span>
          <strong>{ctx.vendorName}</strong> · {ctx.cutoffDate} · Gap {ctx.targetGapFormatted} · Unexplained{" "}
          <strong style={{ color: "#0f5327" }}>{ctx.unexplainedFormatted}</strong> (Rev {ctx.revision})
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: "0.4rem" }}>
          <span
            style={{
              inlineSize: "8px",
              blockSize: "8px",
              borderRadius: "999px",
              background: connStatus === "connected" ? "#0f5327" : "#854905",
              display: "inline-block",
            }}
          />
          {connStatus === "connected" ? "Live stream ready" : "Connecting…"}
          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => clearHistory()}
              style={{
                marginInlineStart: "0.4rem",
                background: "transparent",
                border: "1px solid #b6ab96",
                borderRadius: "5px",
                padding: "0.12rem 0.45rem",
                fontSize: "0.72rem",
                cursor: "pointer",
              }}
            >
              Clear thread
            </button>
          )}
        </span>
      </div>

      {starterChips.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.45rem" }}>
          {starterChips.map((chip, idx) => (
            <button
              key={idx}
              type="button"
              disabled={isBusy}
              onClick={() => handleChipClick(chip)}
              style={{
                padding: "0.4rem 0.7rem",
                borderRadius: "999px",
                border: "1px solid #b6ab96",
                background: "#fffdf9",
                color: "#141920",
                fontSize: "0.79rem",
                fontWeight: 600,
                cursor: "pointer",
                textAlign: "start",
              }}
            >
              {chip}
            </button>
          ))}
        </div>
      )}

      <div
        role="log"
        aria-live="polite"
        style={{
          background: "#f7f3ea",
          border: "1px solid #d8cfbe",
          borderRadius: "8px",
          padding: "0.85rem",
          minBlockSize: "240px",
          maxBlockSize: "420px",
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: "0.65rem",
        }}
      >
        {messages.length === 0 && (
          <div style={{ fontSize: "0.84rem", color: "#566070" }}>
            Ask why this balance differs, propose a manual match across invoices and credit memos, approve a variance to a GL account, or mark a duplicate charge as disputed. Every proposed change shows a confirmation card before updating your reconciliation.
          </div>
        )}

        {messages.map((msg) => {
          const isUser = msg.role === "user";
          return (
            <div
              key={msg.id}
              style={{
                alignSelf: isUser ? "flex-end" : "flex-start",
                maxInlineSize: isUser ? "86%" : "96%",
                padding: "0.65rem 0.85rem",
                borderRadius: "10px",
                background: isUser ? "#141920" : "#ffffff",
                color: isUser ? "#ffffff" : "#141920",
                border: isUser ? "none" : "1px solid #d8cfbe",
                fontSize: "0.86rem",
                lineHeight: 1.5,
              }}
            >
              {msg.parts.map((part, pIdx) => {
                if (part.type === "text") {
                  return isUser ? (
                    <div key={pIdx} style={{ whiteSpace: "pre-wrap" }}>
                      {part.text}
                    </div>
                  ) : (
                    <SafeMarkdown key={pIdx} text={part.text} />
                  );
                }

                // Tool invocation progress cards
                const partAny = part as unknown as Record<string, unknown>;
                const partType = String(partAny.type || "");
                if (partType.startsWith("tool-") || partType === "dynamic-tool") {
                  const toolName =
                    partType === "dynamic-tool"
                      ? String(partAny.toolName || "tool")
                      : partType.replace(/^tool-/, "");
                  const state = String(partAny.state || "running");
                  const isError = state === "output-error" || state === "error";
                  const output = partAny.output as Record<string, unknown> | undefined;
                  const outputFailed = output && output.ok === false;
                  const done = state === "output-available" || state === "result";
                  const pendingAction =
                    output &&
                    output.status === "PENDING_HUMAN_CONFIRMATION" &&
                    output.action &&
                    typeof output.action === "object"
                      ? (output.action as PendingActionItem)
                      : null;

                  return (
                    <div key={pIdx} style={{ marginBlock: "0.4rem" }}>
                      <div
                        data-tool-card={toolName}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "0.45rem",
                          padding: "0.3rem 0.65rem",
                          borderRadius: "6px",
                          background: isError || outputFailed ? "#fdecec" : done ? "#e7f6ec" : "#eef2f6",
                          border: isError || outputFailed ? "1px solid #f1b7b7" : done ? "1px solid #a7dcb9" : "1px solid #cbd5e1",
                          fontSize: "0.76rem",
                          fontFamily: "var(--mono)",
                          color: isError || outputFailed ? "#9b1c1c" : done ? "#0f5327" : "#141920",
                        }}
                      >
                        <span>{isError || outputFailed ? "!" : done ? "✓" : "⋯"}</span>
                        <span>{TOOL_LABELS[toolName] || toolName}</span>
                      </div>
                      {outputFailed && typeof output.error === "string" && (
                        <div style={{ fontSize: "0.76rem", color: "#9b1c1c", marginTop: "0.25rem" }}>
                          {output.error}
                        </div>
                      )}
                      {pendingAction && !dismissedActions.has(pendingAction.actionId) && (
                        <PendingActionCard
                          action={pendingAction}
                          workspaceId={ctx.workspaceId}
                          onConfirmed={(data) => ctx.onSessionUpdated(data)}
                          onCancelled={(id) =>
                            setDismissedActions((prev) => new Set([...prev, id]))
                          }
                        />
                      )}
                    </div>
                  );
                }
                return null;
              })}
            </div>
          );
        })}

        {isBusy && (
          <div
            data-thinking-indicator="true"
            style={{
              alignSelf: "flex-start",
              padding: "0.45rem 0.75rem",
              borderRadius: "8px",
              background: "#efe9dc",
              border: "1px solid #d8cfbe",
              fontSize: "0.8rem",
              color: "#566070",
              fontFamily: "var(--mono)",
            }}
          >
            Analyzing reconciliation lines…
          </div>
        )}
        <div ref={logEndRef} />
      </div>

      <form onSubmit={handleSubmit} style={{ display: "flex", gap: "0.55rem", alignItems: "center" }}>
        <input
          type="text"
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          placeholder="Ask about a variance, propose a manual match, or approve a fee to Bank Charges…"
          aria-label="Message the reconciliation assistant"
          style={{
            flex: 1,
            padding: "0.58rem 0.75rem",
            borderRadius: "7px",
            border: "1px solid #b6ab96",
            fontSize: "0.88rem",
            background: "#ffffff",
            color: "#141920",
          }}
        />
        {isBusy ? (
          <button
            type="button"
            onClick={() => stop()}
            style={{
              padding: "0.58rem 0.9rem",
              borderRadius: "7px",
              border: "1px solid #b42318",
              background: "#fef3f2",
              color: "#b42318",
              fontWeight: 700,
              cursor: "pointer",
              fontSize: "0.85rem",
            }}
          >
            Stop
          </button>
        ) : (
          <button
            type="submit"
            disabled={!inputValue.trim()}
            style={{
              padding: "0.58rem 0.95rem",
              borderRadius: "7px",
              border: "none",
              background: "#b42318",
              color: "#ffffff",
              fontWeight: 700,
              cursor: "pointer",
              fontSize: "0.85rem",
            }}
          >
            Send
          </button>
        )}
      </form>
    </div>
  );
}

let mountedRoot: Root | null = null;
let mountedContainer: HTMLElement | null = null;

export function mountReconChatIsland(container: HTMLElement, ctx: ReconSummaryContext): void {
  if (mountedContainer !== container) {
    if (mountedRoot) mountedRoot.unmount();
    mountedRoot = createRoot(container);
    mountedContainer = container;
  }
  mountedRoot!.render(<ReconChatApp key={`${ctx.workspaceId}:${ctx.sessionId}`} ctx={ctx} />);
}

declare global {
  interface Window {
    ClearReconChat?: {
      mount: typeof mountReconChatIsland;
    };
  }
}

window.ClearReconChat = {
  mount: mountReconChatIsland,
};
