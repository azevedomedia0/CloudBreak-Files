// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Onboarding } from './Onboarding';

afterEach(cleanup);

function setup() {
  const onAddFolder = vi.fn();
  const onConnectAccount = vi.fn();
  const onFinish = vi.fn();
  render(
    <Onboarding defaultName="User" onAddFolder={onAddFolder} onConnectAccount={onConnectAccount} onFinish={onFinish} />,
  );
  return { onAddFolder, onConnectAccount, onFinish, user: userEvent.setup() };
}

describe('Onboarding', () => {
  it('is a labelled dialog', () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'Welcome to CloudBreak Files' })).toBeTruthy();
  });

  it('finishes with the typed name, cleaned up', async () => {
    const { user, onFinish } = setup();
    await user.type(screen.getByRole('textbox'), '  Ada   Lovelace ');
    await user.click(screen.getByRole('button', { name: 'Get started' }));
    expect(onFinish).toHaveBeenCalledWith('Ada Lovelace');
  });

  it('keeps the default name when the field is left empty', async () => {
    const { user, onFinish } = setup();
    await user.click(screen.getByRole('button', { name: 'Skip for now' }));
    expect(onFinish).toHaveBeenCalledWith('User');
  });

  it('Escape skips instead of trapping the user', async () => {
    const { user, onFinish } = setup();
    await user.keyboard('{Escape}');
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it('closes the welcome screen before starting add-folder or connect-account', async () => {
    const { user, onFinish, onAddFolder, onConnectAccount } = setup();
    await user.click(screen.getByRole('button', { name: /Add a folder/ }));
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(onAddFolder).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: /Connect a cloud account/ }));
    expect(onConnectAccount).toHaveBeenCalledTimes(1);
  });
});
