import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withReauth as retryWithReauth } from '../../../api/client';
import { ApiError } from '../../../api/errors';

const reauth = vi.fn(async () => {});
const withReauth = vi.fn(<T,>(fn: () => Promise<T>) => retryWithReauth(fn, reauth));

vi.mock('../../../auth/useAuth', () => ({
  useAuth: () => ({ withReauth }),
}));

import { ApplePayBody } from '../Dialogs';

const IDLE = { status: 'idle' as const };
const stale = () => new ApiError('REAUTH_REQUIRED', 'Please confirm with your wallet.', 403);
/** Let pending promises settle and React commit, without moving the clock. */
const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('ApplePayBody', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    reauth.mockClear();
    withReauth.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks the wallet once for the first check, then polls without prompting', async () => {
    const fetchCode = vi.fn().mockRejectedValueOnce(stale()).mockResolvedValue(IDLE);
    render(<ApplePayBody cardId="c1" onClose={() => {}} fetchCode={fetchCode} />);
    await flush();
    expect(reauth).toHaveBeenCalledTimes(1);
    expect(fetchCode).toHaveBeenCalledTimes(2); // refused, then retried after the signature
    expect(screen.getByText('Waiting for the code')).toBeInTheDocument();

    await tick(4000 * 3);
    expect(fetchCode).toHaveBeenCalledTimes(5);
    expect(withReauth).toHaveBeenCalledTimes(1);
    expect(reauth).toHaveBeenCalledTimes(1);
  });

  it('does not prompt at all while the session is still fresh', async () => {
    const fetchCode = vi.fn().mockResolvedValue(IDLE);
    render(<ApplePayBody cardId="c1" onClose={() => {}} fetchCode={fetchCode} />);
    await flush();
    await tick(4000 * 2);
    expect(fetchCode).toHaveBeenCalledTimes(3);
    expect(reauth).not.toHaveBeenCalled();
  });

  it('stops polling when the fresh window ends mid-poll and offers to confirm again', async () => {
    const fetchCode = vi.fn().mockResolvedValueOnce(IDLE).mockRejectedValueOnce(stale());
    render(<ApplePayBody cardId="c1" onClose={() => {}} fetchCode={fetchCode} />);
    await flush();
    expect(fetchCode).toHaveBeenCalledTimes(1);

    await tick(4000);
    expect(fetchCode).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).toHaveTextContent('wallet confirmation has expired');
    const again = screen.getByRole('button', { name: 'Confirm with wallet' });

    // No more polls and no wallet prompts while paused.
    await tick(4000 * 3);
    expect(fetchCode).toHaveBeenCalledTimes(2);
    expect(reauth).not.toHaveBeenCalled();

    // Confirming again signs once, then polling resumes.
    fetchCode.mockRejectedValueOnce(stale()).mockResolvedValue(IDLE);
    fireEvent.click(again);
    await flush();
    expect(reauth).toHaveBeenCalledTimes(1);
    expect(fetchCode).toHaveBeenCalledTimes(4);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Confirm with wallet' })).toBeNull();
    await tick(4000);
    expect(fetchCode).toHaveBeenCalledTimes(5);
    expect(reauth).toHaveBeenCalledTimes(1);
  });

  it('stays paused with a retry button when the wallet signature is refused', async () => {
    reauth.mockRejectedValueOnce(Object.assign(new Error('User rejected the request.'), { code: 4001 }));
    const fetchCode = vi.fn().mockRejectedValue(stale());
    render(<ApplePayBody cardId="c1" onClose={() => {}} fetchCode={fetchCode} />);
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('You declined in your wallet');
    expect(screen.getByRole('button', { name: 'Confirm with wallet' })).toBeInTheDocument();
    await tick(4000 * 2);
    expect(fetchCode).toHaveBeenCalledTimes(1);
    expect(reauth).toHaveBeenCalledTimes(1);
  });

  it('shows a delivered code from the first check', async () => {
    const fetchCode = vi.fn().mockResolvedValue({
      status: 'delivered',
      code: '482913',
      receivedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      expiresInSec: 600,
    });
    render(<ApplePayBody cardId="c1" onClose={() => {}} fetchCode={fetchCode} />);
    await flush();
    expect(screen.getByTestId('otp')).toHaveTextContent('482913');
  });
});
