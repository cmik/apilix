// @vitest-environment jsdom

import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import VarInput from './VarInput';

afterEach(cleanup);

describe('VarInput password reveal', () => {
  it('has no reveal button for a plain text field', () => {
    render(<VarInput value="abc" onChange={() => {}} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('always makes the input fill its wrapper so it never overflows sibling buttons', () => {
    render(<VarInput value="abc" onChange={() => {}} className="flex-1" />);
    const cls = screen.getByDisplayValue('abc').className;
    expect(cls).toContain('w-full');
    expect(cls).toContain('min-w-0');
    expect(cls).not.toContain('pr-8');
  });

  it('toggles a password field between masked and visible', () => {
    render(<VarInput type="password" value="{{secret}}" onChange={() => {}} className="x" />);
    const input = screen.getByDisplayValue('{{secret}}');
    expect(input).toHaveAttribute('type', 'password');
    expect(input.className).toContain('pr-8');

    const btn = screen.getByRole('button', { name: 'Reveal value' });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(btn);
    expect(input).toHaveAttribute('type', 'text');
    expect(screen.getByRole('button', { name: 'Hide value' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Hide value' }));
    expect(input).toHaveAttribute('type', 'password');
  });

  it('is hidden again when the field switches to plain and back to password', () => {
    const { rerender } = render(<VarInput type="password" value="v" onChange={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reveal value' }));
    rerender(<VarInput type="text" value="v" onChange={() => {}} />);
    rerender(<VarInput type="password" value="v" onChange={() => {}} />);
    expect(screen.getByDisplayValue('v')).toHaveAttribute('type', 'password');
  });
});
