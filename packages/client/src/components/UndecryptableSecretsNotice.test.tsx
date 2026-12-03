// @vitest-environment jsdom

import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import UndecryptableSecretsNotice from './UndecryptableSecretsNotice';

afterEach(() => {
  cleanup();
});

const BLOB = 'djEw' + 'A'.repeat(40);

describe('UndecryptableSecretsNotice', () => {
  it('renders nothing when every secret is readable', () => {
    const { container } = render(<UndecryptableSecretsNotice secretValues={['hunter2', '']} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('warns with the number of undecryptable secrets', () => {
    render(<UndecryptableSecretsNotice secretValues={[BLOB, 'plain', BLOB]} />);
    expect(screen.getByRole('alert')).toHaveTextContent('2 secret values cannot be decrypted on this computer');
  });

  it('uses the singular for one value', () => {
    render(<UndecryptableSecretsNotice secretValues={[BLOB]} />);
    expect(screen.getByRole('alert')).toHaveTextContent('1 secret value cannot be decrypted');
  });
});
