// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import ScriptEditor from './ScriptEditor';

afterEach(() => cleanup());

describe('ScriptEditor highlighting', () => {
  it('colours the script (keywords, strings, comments) and keeps the textarea editable', () => {
    const onChange = vi.fn();
    const { container } = render(
      <ScriptEditor value={"// hi\nconst id = apx.environment.get('userId');"} onChange={onChange} />
    );
    const overlay = container.querySelector('.code-highlight');
    expect(overlay?.querySelector('.token.keyword')?.textContent).toBe('const');
    expect(overlay?.querySelector('.token.string')?.textContent).toBe("'userId'");
    expect(overlay?.querySelector('.token.comment')?.textContent).toBe('// hi');
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta).not.toBeNull();
    expect(ta.value).toContain('const id');
  });

  it('shows the same highlighting for the mock-server variant', () => {
    const { container } = render(<ScriptEditor variant="mock" value="respond(200, { ok: true });" onChange={() => {}} />);
    expect(container.querySelector('.code-highlight .token.number')?.textContent).toBe('200');
  });
});
