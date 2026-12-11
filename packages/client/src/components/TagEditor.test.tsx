// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import TagEditor from './TagEditor';
import ItemTagsModal from './ItemTagsModal';

afterEach(cleanup);

function Harness({ initial = [] as string[], inherited = [] as string[] }) {
  const [tags, setTags] = useState(initial);
  return <><TagEditor tags={tags} onChange={setTags} inherited={inherited} /><output>{tags.join('|')}</output></>;
}

describe('TagEditor', () => {
  it('adds tags with Enter and comma, normalised and without duplicates', async () => {
    render(<Harness />);
    const input = screen.getByLabelText('Tags');
    await userEvent.type(input, '#Smoke{Enter}auth,smoke{Enter}');
    expect(screen.getByRole('status')).toHaveTextContent('smoke|auth');
    expect(input).toHaveValue('');
  });

  it('refuses an invalid tag and keeps the text to fix it', async () => {
    render(<Harness />);
    const input = screen.getByLabelText('Tags');
    await userEvent.type(input, 'two words{Enter}');
    expect(screen.getByText(/"two words" is not a valid tag/)).toBeInTheDocument();
    expect(input).toHaveValue('two words');
    expect(screen.getByRole('status')).toHaveTextContent('');
  });

  it('removes a tag with its button or with Backspace, and shows inherited tags read-only', async () => {
    render(<Harness initial={['a', 'b', 'c']} inherited={['folder-tag']} />);
    await userEvent.click(screen.getByLabelText('Remove tag b'));
    expect(screen.getByRole('status')).toHaveTextContent('a|c');
    await userEvent.type(screen.getByLabelText('Tags'), '{Backspace}');
    expect(screen.getByRole('status')).toHaveTextContent(/^a$/);
    expect(screen.getByTitle('Inherited from a folder')).toHaveTextContent('folder-tag');
    expect(screen.queryByLabelText('Remove tag folder-tag')).not.toBeInTheDocument();
  });
});

describe('ItemTagsModal', () => {
  it('saves the edited tags, including text not yet confirmed', async () => {
    const onSave = vi.fn(); const onClose = vi.fn();
    render(<ItemTagsModal kind="folder" name="Orders" tags={['orders']} inherited={[]} suggestions={[]} onSave={onSave} onClose={onClose} />);
    expect(screen.getByText(/Every request in this folder carries these tags too/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Tags'), 'slow');
    await userEvent.click(screen.getByText('Save'));
    expect(onSave).toHaveBeenCalledWith(['orders', 'slow']);
    expect(onClose).toHaveBeenCalled();
  });

  it('Save keeps the dialog open while the field holds an invalid tag, then saves once it is fixed', async () => {
    const onSave = vi.fn(); const onClose = vi.fn();
    render(<ItemTagsModal kind="request" name="Login" tags={['auth']} inherited={[]} suggestions={[]} onSave={onSave} onClose={onClose} />);
    const input = screen.getByLabelText('Tags');
    await userEvent.type(input, 'two words');
    await userEvent.click(screen.getByText('Save'));
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText(/"two words" is not a valid tag/)).toBeInTheDocument();
    expect(input).toHaveValue('two words');
    await userEvent.clear(input);
    await userEvent.type(input, 'two-words');
    await userEvent.click(screen.getByText('Save'));
    expect(onSave).toHaveBeenCalledWith(['auth', 'two-words']);
    expect(onClose).toHaveBeenCalled();
  });

  it('Cancel does not save', async () => {
    const onSave = vi.fn(); const onClose = vi.fn();
    render(<ItemTagsModal kind="request" name="Login" tags={[]} inherited={['auth']} suggestions={['smoke']} onSave={onSave} onClose={onClose} />);
    await userEvent.click(screen.getByText('Cancel'));
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});
