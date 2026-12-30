import { expect, it } from 'vitest';

import { Leave, saysYes } from '../src/services/fastComputerUse/leave';

const order = { label: 'Place order', window: 'Shop: Bag', operation: 'press:1', scope: 2 };

it.each(['Yes', 'yes please', 'OK, go ahead', "Yeah mate, that's fine", 'Sure, press it'])(
  'takes "%s" as a yes',
  (words) => {
    expect(saysYes(words)).toBe(true);
  },
);

it.each(['OK, but not that one', 'OK now show me shoes', 'Yes, but the other one', 'No', 'Please', 'Okay wait'])(
  'does not take "%s" as a yes',
  (words) => {
    expect(saysYes(words)).toBe(false);
  },
);

it('counts a yes once, for the step that was asked about', () => {
  const leave = new Leave();
  leave.ask(order);
  leave.heard('Yes please');
  expect(leave.take({ ...order, window: 'Other shop: Bag' })).toBe(false);
  expect(leave.take(order)).toBe(true);
  expect(leave.take(order)).toBe(false);
});

it('forgets a yes when the person says something else', () => {
  const leave = new Leave();
  leave.ask(order);
  leave.heard('Yes');
  leave.heard('Show me the sizes first');
  expect(leave.take(order)).toBe(false);
});

it.each(['Did you send it?', 'Yes, send it', 'Place the order', 'Yes?', "Don't send it", 'Buy me a nice shirt'])(
  'never treats "%s" as authority for a final press',
  (words) => {
    const leave = new Leave();
    const send = { ...order, label: 'Send', window: 'Mail: Reply' };
    leave.ask(send);
    leave.heard(words);
    expect(leave.take(send)).toBe(false);
    expect(leave.take(order)).toBe(false);
  },
);

it('needs an exact operation and authority binding and cannot mint leave after refusal', () => {
  const leave = new Leave();
  leave.heard('Yes');
  expect(leave.take(order)).toBe(false);
  leave.ask(order);
  leave.heard('Yes');
  for (const changed of [{ label: 'Pay now' }, { operation: 'press:2' }, { scope: 3 }])
    expect(leave.take({ ...order, ...changed })).toBe(false);
  expect(leave.take(order)).toBe(true);
  expect(leave.take(order)).toBe(false);
});
