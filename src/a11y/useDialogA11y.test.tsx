// @vitest-environment jsdom
import React, { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useDialogA11y } from './useDialogA11y';

const Dialog: React.FC<{ onClose: () => void; name: string; children?: React.ReactNode }> = ({ onClose, name, children }) => {
  const { dialogProps, titleId } = useDialogA11y({ onClose });
  return (
    <div {...dialogProps}>
      <h2 id={titleId}>{name}</h2>
      <button type="button">First</button>
      <input aria-label={`${name} field`} />
      <button type="button" onClick={onClose}>Last</button>
      {children}
    </div>
  );
};

const Harness: React.FC = () => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open</button>
      <button type="button">Elsewhere</button>
      {open && <Dialog name="Settings" onClose={() => setOpen(false)} />}
    </>
  );
};

describe('useDialogA11y', () => {
  it('exposes a labelled modal dialog and moves focus inside on open', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Open' }));

    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));
  });

  it('traps Tab and Shift+Tab inside the dialog', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Open' }));

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Settings field' }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Last' }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Last' }));
  });

  it('pulls focus back when it escapes (for example after clicking the backdrop)', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    screen.getByRole('button', { name: 'Elsewhere' }).focus();
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open' });
    await user.click(trigger);
    expect(screen.getByRole('dialog')).toBeTruthy();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('only the top-most dialog reacts to Escape', async () => {
    const user = userEvent.setup();
    const Nested: React.FC = () => {
      const [outer, setOuter] = useState(true);
      const [inner, setInner] = useState(true);
      return outer ? (
        <Dialog name="Outer" onClose={() => setOuter(false)}>
          {inner && <Dialog name="Inner" onClose={() => setInner(false)} />}
        </Dialog>
      ) : null;
    };
    render(<Nested />);
    expect(screen.getByRole('dialog', { name: 'Inner' })).toBeTruthy();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Inner' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Outer' })).toBeTruthy();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
