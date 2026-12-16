// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../store', () => ({
  generateId: () => 'id',
  useApp: () => ({ state: { workspaces: [{ id: 'w1', name: 'Default', color: '#fff', createdAt: '', updatedAt: '' }], activeWorkspaceId: 'w1', collections: [], environments: [], globalVariables: {}, responseSchemas: [], databases: [] }, dispatch: vi.fn() }),
}));
vi.mock('../api', () => ({}));

import WorkspaceManagerModal from './WorkspaceManagerModal';

afterEach(() => cleanup());

describe('WorkspaceManagerModal', () => {
  it('is rendered in <body>, outside the stacking context of the activity bar that opens it', () => {
    // The activity bar has z-10: a modal inside it would stay under the code editors of the request builder (z-10, later in the page).
    const { container } = render(<div style={{ zIndex: 10 }}><WorkspaceManagerModal onClose={() => {}} /></div>);
    const overlay = document.body.querySelector('.fixed.inset-0.z-50');
    expect(overlay).not.toBeNull();
    expect(container.contains(overlay)).toBe(false);
    expect(overlay!.parentElement).toBe(document.body);
  });
});
