import { useMemo } from 'react';
import { splitPlainUrls } from '../markdown-links';

/**
 * Renders plain user text with HTTP(S) URLs turned into external links.
 * Preserves whitespace, newlines, and markdown-like characters verbatim.
 */
export function LinkifiedText({ text }: { text: string }) {
  const parts = useMemo(() => splitPlainUrls(text), [text]);
  if (parts.length === 0) return null;
  if (parts.length === 1 && parts[0]!.kind === 'text') return <>{parts[0]!.value}</>;
  return (
    <>
      {parts.map((part, index) => (part.kind === 'url'
        ? <a key={index} className="bubble-link" href={part.value} target="_blank" rel="noopener noreferrer">{part.value}</a>
        : part.value))}
    </>
  );
}
