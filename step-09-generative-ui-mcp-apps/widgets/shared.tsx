import { useApp, useDocumentTheme, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { type ReactNode, useCallback, useState } from "react";

/**
 * Shared plumbing for the three widgets. Only the STANDARD MCP Apps API
 * (@modelcontextprotocol/ext-apps) is used: no window.openai, nothing specific
 * to Claude or ChatGPT, so the same bundle runs in both.
 *
 * Each widget:
 *  1. connects to the host (useApp) and receives the tool's result
 *     (`structuredContent`), which the server already scoped to the signed-in company;
 *  2. calls tools back through the host (app.callServerTool). Those calls go to
 *     the same /mcp endpoint with the same token, so the server re-checks the
 *     company and role on every callback: the widget never decides who it is.
 */

export interface ToolOutcome<T> {
  data?: T;
  error?: string;
}

type CallToolResultLike = {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
};

/** Reads a tool result into data or a readable error. Never throws. */
export function readResult<T>(result: CallToolResultLike | undefined): ToolOutcome<T> {
  if (!result) return { error: "The server sent no answer." };
  const text = result.content?.find((c) => c.type === "text")?.text;
  if (result.isError) return { error: text ?? "The request was refused." };
  if (result.structuredContent === undefined) return { error: "The server answered without data for this screen." };
  return { data: result.structuredContent as T };
}

/** Calls one of the server's tools from the widget, through the host. */
export async function callTool<T>(app: App | null, name: string, args: Record<string, unknown>): Promise<ToolOutcome<T>> {
  if (!app) return { error: "Not connected to the chat yet. Try again in a moment." };
  try {
    return readResult<T>((await app.callServerTool({ name, arguments: args })) as CallToolResultLike);
  } catch (err) {
    // Show a calm message; the details stay in the console.
    console.error("callServerTool failed:", (err as Error).name);
    return { error: "The request couldn't be completed. Try again." };
  }
}

/**
 * Connects to the host and keeps the latest tool result in state.
 * `setData` lets the widget replace it after a callback (next page, new grouping).
 */
export function useWidget<T>(name: string) {
  const [outcome, setOutcome] = useState<ToolOutcome<T> | null>(null);
  // The arguments the model gave the tool (filters, grouping), so a callback can repeat them.
  const [input, setInput] = useState<Record<string, unknown>>({});
  const { app, isConnected, error: connectionError } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true, // the iframe grows and shrinks with the content
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput((params.arguments ?? {}) as Record<string, unknown>);
      created.ontoolresult = (result) => setOutcome(readResult<T>(result as CallToolResultLike));
    },
  });
  useHostStyles(app); // applies the host's colours and fonts
  const theme = useDocumentTheme();
  const setData = useCallback((data: T) => setOutcome({ data }), []);
  return { app, isConnected, connectionError, outcome, input, setData, theme };
}

/** Wraps a widget with the loading and error states every one of them needs. */
export function Frame({
  title,
  children,
  waiting,
  error,
}: {
  title: string;
  children?: ReactNode;
  waiting?: boolean;
  error?: string | null;
}) {
  return (
    <main className="widget" aria-label={title}>
      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : waiting ? (
        <p className="notice" role="status">
          Loading…
        </p>
      ) : (
        children
      )}
    </main>
  );
}

/** Money as the company's currency, with thousands separators. */
export function money(amount: string | number, currency: string) {
  const n = Number(amount);
  const formatted = Number.isFinite(n) ? n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 }) : String(amount);
  return `${currency} ${formatted}`;
}
