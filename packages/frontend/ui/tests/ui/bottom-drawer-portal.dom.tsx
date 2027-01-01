import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { BottomDrawer, BottomDrawerContent, BottomDrawerTitle } from '@scani/ui/ui/bottom-drawer';
import { act } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

/**
 * A list opened from a drawer is portalled OUT of it in the DOM and stays
 * inside it for React, so the list's pointer events bubble to the drawer. The
 * drawer used to read them as its own drag: choosing an option moved the sheet,
 * captured the pointer, and left the option unchosen and the list open.
 */

let root: Root;
let container: HTMLElement;
let chosen = 0;

function Form() {
  return (
    <BottomDrawer open>
      <BottomDrawerContent aria-describedby={undefined}>
        <BottomDrawerTitle>Form</BottomDrawerTitle>
        <button type="button" id="trigger">
          Category
        </button>
        {createPortal(
          <button type="button" id="option" onClick={() => (chosen += 1)}>
            Food
          </button>,
          document.body
        )}
      </BottomDrawerContent>
    </BottomDrawer>
  );
}

const byId = (id: string) => document.getElementById(id) as HTMLElement;
const sheet = () => document.querySelector('[role="dialog"]') as HTMLElement;

async function pointer(
  target: HTMLElement,
  type: string,
  clientY: number,
  { buttons = 1, pointerType = 'mouse' }: { buttons?: number; pointerType?: string } = {}
) {
  await act(async () => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        pointerType,
        buttons,
        clientY,
      })
    );
  });
}

beforeEach(async () => {
  chosen = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<Form />));
  sheet().setPointerCapture = () => {};
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

describe('a list portalled out of a bottom drawer', () => {
  test('moving from the trigger to an option does not drag the sheet', async () => {
    const atRest = sheet().style.transform;
    // No pointerup on the trigger: an open list takes pointer events away from
    // the drawer, so the drawer never hears the release.
    await pointer(byId('trigger'), 'pointerdown', 348);
    await pointer(byId('option'), 'pointermove', 401, { buttons: 0 });
    expect(sheet().style.transform).toBe(atRest);
    expect(sheet().style.userSelect).toBe('');
  });

  test('a finger that shifts on an option still chooses it', async () => {
    const atRest = sheet().style.transform;
    const touch = { pointerType: 'touch' };
    await pointer(byId('option'), 'pointerdown', 401, touch);
    await pointer(byId('option'), 'pointermove', 409, touch);
    expect(sheet().style.transform).toBe(atRest);
    await pointer(byId('option'), 'pointerup', 409, { ...touch, buttons: 0 });
    await act(async () => byId('option').click());
    expect(chosen).toBe(1);
  });

  test('a mouse that moves over the sheet with no button down does not drag it', async () => {
    const atRest = sheet().style.transform;
    await pointer(byId('trigger'), 'pointerdown', 348);
    await pointer(byId('trigger'), 'pointermove', 420, { buttons: 0 });
    expect(sheet().style.transform).toBe(atRest);
  });

  test('a drag that starts on the sheet still moves it', async () => {
    const atRest = sheet().style.transform;
    await pointer(byId('trigger'), 'pointerdown', 348);
    await pointer(byId('trigger'), 'pointermove', 420);
    expect(sheet().style.transform).not.toBe(atRest);
  });
});
