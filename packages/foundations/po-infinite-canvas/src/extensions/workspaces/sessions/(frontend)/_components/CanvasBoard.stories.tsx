/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. Every fixture is literal data: previews are
 * the shapes `POST /previews` answers, and media URLs are small inline PNG
 * stills standing in for the host file route, so renders are deterministic.
 * The video card has no playable clip here, so it shows its poster fallback.
 */
import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';

import type { CanvasBoardDocument } from '../../../../../types/canvasBoard';
import type { CanvasNodeTypeContribution, CanvasNodeTypeRenderProps } from '../../../../../types/canvasNodeType';
import { rankSuggestions } from '../_lib/canvasAddSuggestions';
import type { CanvasNodePreview } from '../_lib/canvasView';
import { CanvasBoard, type CanvasBoardProps, type CanvasBoardStatus } from './CanvasBoard';

const HOME_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAADICAIAAAAWZq/8AAADX0lEQVR42u3cPa6CQBiGUVZEZekCWJKLcH1TTDULILGwMVTE1sJIhPlhTvL0N3n5ToXc4XKdJDXaYAIJYEkASwJYAlgSwJIAlgSw1B/gZXkVyePR1kJMu5fzb/3ydwEWwAADLIABBlgAAywBDLAABhhgAQwwwALYDzkkv8SSBLAkgCUBLAEsCWBJAEsAS2oEcKlfWUn6P4AlgCUBLAlgCWBJAEsCWBLAEsCSAJYEsASwJIAlAayzNz+e+ghgAQzwlnxO3XMAAyyABbAABhhgAQywAAYYYAEMMMACGGCABTDAAhhggAUwwAALYIDdMcAAAyyABbAABljyOSHAEsAAC2CAARbAAEsAAywBDLAABhhgAdwv4BCTKg9ggAEGGGCABTDAAAtggAEGGGCACQEYYIAFsAAWwABLAAMsAQywAAYYYAEMsAQwwBLAXiN5FQQwwAADDDDAAhhggAUwwAADDDDAAAMMMMACGGCAAQYYYD/kEMAASwADLIAFsAAGWAIYYAlggAUwwAALYIAlgAGWAAZYAAMMsAAG+N14vzUdSAADDLAABhhggAEGGGCAAQZYAAMMsAAGGGCAAQYYYIABBlgAAwwwwAIYYIABBlgAAwywAAYYYIABBhhggAEGWAADDLAABhhggAEGGGCAAQZYAPundgJYAAtggCWAAZYABlgSwBLAkgCWBLAkgCWAJQEsCWAJYEkASwJYEsASwJLOBdgnYN8/BLOMfY77kBBgB2ofgOVA7QOwA7WPfQB2oPYBGGAHah+APQDL2AdgB2ofgPMCDjFVWD0Hah/7AOxA7QMwwA7UPgB7APaxD8AO1D72AdiB2gdgr5G8JrGP98AOVPYB2IHaB2CAHah9APYAHKh9AHag9jGO10g1vEKwj32O2AdgB2ofgAF2oPYB2IHaxz4AO1D7AAywA7UPwF4AeE1iH++BHah97AOwA7UPwAA7UPsA7AHYxz4AO1D7AAywA7UPwB6AA7UPwA7UPvYB2IHaB2CAHah9APYA7GMfgB2ofewDsAO1D8AAO1D7AOxAZR+AHah9AAbYgdoHYA/AgdoHYAdqH/sA7EDtAzDADtQ+AHsA9rEPwA7UPvbJA1hS2QCWAJYEsCSAJYAlASwJYEkASwBLAlgSwBLAkgCWlLUV4PClZG3RuIAAAAAASUVORK5CYII=';
const CHECKOUT_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAADICAIAAAAWZq/8AAADG0lEQVR42u3dsY2EMBBAUSoiItwCKIkiqG8DIgpAIiBBRNsDsNgzPOlXMDdPOsnG23SfXlLQGiOQAJYEsCSAJYAlASwJYEkAS+8DfBx7kfx5JIAlgAGWAAZYAlgSwBLAAEsAAyy5yCEBLAlgSQBLAlgCWBLAkgCWADYFKSzgUresJF0PYAlgSQBLAlgCWBLAkgCWBLAEsCSAJQEsASwJYElxAPuY664s4rJuWtYNYIABBhhggAEGWAADDDDAAAMMMMAAAwwwwAADLIABBhhggAEGGGCAARbAAAMMMMAA+5hBOQB/pzlcAAtggAEWwABLAAMsAQywAAYYYDlGcowkAQywBDDAAhhgCWCAJYDrB2zcumsRTQxgAQywoasmwJkuaQAsgAEGWAADDLAABlgAA1wN4Ld9OyKAAQYYYP/NAQwwwAADLIABBtgiAgwwwACbm2MkAQywoQtggGUR7RLAAtjcABbAAEsAAyyA5VE7edQOYAlggCWAARbAAAMsgAGWAAZYAhhgAQywBDDAEsCuUspVSnMDWAADbOgCGGBZRLsEsAA2N4AFMMCGLoDzAfawuwAGGGCAzQ1ggAEGGGABDDDAFhFggAEG2NwcIwlggA1dAAMsi2iXABbAABu6AAZYFtEuASyAzc2jdvKoHcASwABLAAMsgAEGWAADLAEMsAAWwAIYYAlggCWAXaWUq5TmBrAABtjQBTDAsoh2CWABDDDAAhhgCeDogD3sLoABBhhgcwMYYIABBlgAAwywRQQYYIABNjfHSAIYYEPX3wG345AygAUwwAALYIAlgAEWwAADLIABlmp41A5ggAUwwBLAAEsAAyyAAQZYAAMsAQywAAYYYPlxM58TSgADLAEMsAAGGGABDLAEMMASwAALYIDPDz3rIfu5INTzAQywABbAAhhgCWCABTDAAAtggCWAAZYABlgAAwywAAZYAhhgAQwwwAIYYAlggCWAARbAAAMsgAGWAAZYAhhgAQwwwAIYYKkMYEkASwJYAlgSwJIAlgSwBLAkgCUBLAlgCWBJAEsCWAJYEsCSAJYEsJSuH2qHTK4nP/moAAAAAElFTkSuQmCC';
const PAYMENT_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAADICAIAAAAWZq/8AAADFklEQVR42u3asQ1AQBSAYROplAYwg0nUaoOZRCVRaOQqAyhERO5efMk/wXPfKe5VTdtJClplBBLAkgCWBLAEsCSAJQEsCWDpf4BTOrLk80gASwADLAEMsASwJIAlgAGWAAZYssghASwJYEkASwJYAlgSwJIAlgA2BSks4FxbVpLeB7AEsCSAJQEsASwJYEkASwJYAlgSwJIAlgCWBLAkgCUBLAEsCWBJAH9dP84qPKcUYIABBhhgAQwwwAIYYIABBhhgQgAGGGABDDDAAhhggAEGGGABDDDAAhhggAEWwAADDDDAAhhggAUwwAADDDDA9y3z8FGIAgwwwAADDDDAAAMMMMAAAwywAAYYYIABBhhggAEGGGCAAQYYYIAFMMAAAwwwwAADLIABBhhggAEGGGCAAQYYYIABBlgAAwwwwAADDDDAAAMMMMAAAwwwwAIYYIAFMMAAC2CAAQYYYIAFMMAAC2CAAQZYAAMMMMAAC2CAARbAAAMMMMAAC2CAARbAAAMsgAEGGGCAARbAAAMsgAEGGGCABTDAAAMsgAEGWAADDDDAAAMsgAEGWAADXBJgs8p1LZonwAADDDDAAhhggE0VYIABBhhgR80xAhhggAUwwAADbPIAW+SwyAEwwAIYYIAFMMAAAyyAAQYYYIAFMMCekVxAAAMMMMAAAwwwwAADDDDAAAMMMMAAAwwwwAALYIABFsAAAwwwwKYAMMAAAyyAAQZYAAMMMMAAAyyAAQZYAAMMsAAGGGCAAQZYAAMsCWAJYEkASwJYEsASwJIAlgSwJIAlgCUBLAlgCWBJAEdt3XYVnlMKMMAAAwywAAYYYAEMMMAAAwwwIQADDLAABhhgAQwwwAADDLAABhhgAQwwwAALYIABBhhgAQwwwAIYYIABBhhgAQwwwAIYYIAFMMAAAwywJIAlASwBbAoSwJIAlgSwBLAkgJWzehoMAWDFc3vNWABWVL0MA6zYehkGWAALYAEsgPVUL8MAyx9YAAtgASyAAZZ3YAEsm1gCWHahBbAEsCSAJQEsCWAJYEkASwJYAlhSrE7wU/KO4BVfjQAAAABJRU5ErkJggg==';
const F1_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAACWElEQVR42u3bsQ2DMABEUYaiZABG8kyZIzNQZYjUVBkgSkIosM9+0pvApy8X4On+eAKhJkcAAgYEDAgYBAwIGBAwIGAQMCBgQMAgYEDAgIABAYOAAQEDAgYEDAIGBAwIGAQMCBgQMNBhwPtWLAcZAe9bOcKWCDgyXRkj4Ph0ZYyA49OVMQLuoV4NI+DsejWMgLPr1TACzq5XwwhYwCDgSvVqGAELGARcqV4NI2ABg4Ar1athBCxgELCAQcACRsACBgELGMYJuEq9GkbAbmAQsIBBwAJGwAIGAQsYBCxg8BpJvQhYwCDgFho2NgIWMAj48oYtjYAFDAK+vGEzI+DUhm2MgFMbNjACTm3Yugg4MmO7IuDIjC2KgCMztiUCziBXCA4YEDAIGBAwIGAQMCDg0+ZlNQwkBTwv6ydGgqYD/lKvhqHpgH/Wq2FoNOCD9WoYmgv4r3o1DAIGAQsYBCxgSA34RL0aBjcwCFjAIGABg4BBwP7EAgH7FxoGCthrJBjlO7DBQMAgYAGDgAUMAgYBCxgELGAQsIBBwCBgAYOABQwCBgQMAhYwCFjAIGAQsIBBwAIGAQsYBAwCFjAIWMAgYBCwgEHAAgYBCxgEDAIWMAhYwCBgAcN7wOVWgFACBgEDAgYEDAIGBAwIGBAwCBgQMCBgEDAgYEDAgIBBwICAAQEDAgYBAwIGBAwCBgQMCBgQMAgYEDAgYEDAIGBAwICAQcCAgAEBAwIGAQMCBgQMAnYKIGBAwICAQcCAgAEBAwIGAQMCBgQMAgYEDAgYEDAIGBAwIGBAwNCFF025lfBR15fzAAAAAElFTkSuQmCC';
const F2_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAACa0lEQVR42u3bsQ3CMABFwQxFyQCZhoaGcZiIMnNQU1FSIaWK9ZyTboIvPbmwvby2NxC1mAAEDAgYEDAIGBAwIGBAwCBgQMCAgEHAgIABAQMCBgEDAgYEDAgYBAwIGBAwCBgQMCBgQMABn+1hBAScyXUPQyHgZLoyRsD5dGWMgPPpyhgBz1CvhhFwu14NI+B2vRpGwO16NYyABYyAGVSvhhGwgBEwg+rVMAIWMAJmUL0aRsACRsAIGAELWMAIWMAIGAEjYPVqGAFrWL0IWMAIGAEjYAELGAEL2PICRsAIGL+RELCABYyAp2/Y1AhYwAiYwxs2MgIWMALm8IbNi4CrDRsWAVcbNikCrjZsTASczNiACDiZsdEQcDJjQyHgTNJGQMAgYEDA7HS5rkZAwLFo/zEOAq7Wq2EE3K5Xwwi4Xa+GEXC7Xg0jYAEjYASMgBEwAj5RvRpGwE5gBIyAEbCABYyABQwC9hILAeMtNALWsHoR8HT3wHZDwAJGwAgYAQtYwAhYwCBgASNgBIyABSxgBCxgBIyAETACRsACBgELGAEjYAQsYAEjYAEjYCsIGAEjYAQsYAEjYAEjYASMgBEwAhYwCFjACBgBI2ABCxgBCxgBI2AEjIARsIAFjIAFjIARMAIWsIARsIDhF/DteQeiBAwCBgQMCBgEDAgYEDAgYBAwIGBAwCBgQMCAgAEBg4ABAQMCBgQMAgYEDAgYBAwIGBAwIGAQMCBgQMCAgEHAgIABAYOAAQEDAgYEDAIGBAwIGARsBRAwIGBAwCBgQMCAgAEBg4ABAQMCBgEDAgYEDAgYBAwIGBAwIGCYwhdpQ/TW04MD6AAAAABJRU5ErkJggg==';
const F3_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAACc0lEQVR42u3bsQ2DMBRFUYZKyQBMk5pJGCKTMEHmSJ2KBUBEFP4850hngiddubA9fNYXEGowAQgYEDAgYBAwIGBAwICAQcCAgAEBg4ABAQMCBgQMAgYEDAgYEDAIGBAwIGAQMCBgQMCAgLmd73s2goCJyfUXhhIwkenKWMDEpytjAROfrowFTA/1aljAZNerYQGTXa+GBUx2vRoWMAIWMBTVq2EBI2ABQ1G9GhYwAhYwFNWrYQEjYAGDgAWMgAUsYAQsYBCwgFGvhgWMhtUrYAQsYBCwgBGwgAWMgC0vYAQsYPAbScAIWMACpvuGTS1gBCxgaN6wkQWMgAUMzRs2r4BJbdiwAia1YZMKmNSGjSlgIjM2oICJzNhoAqbYY5wuZGw3AVMZ7ZHdk9liAiag3qOGETAZ9WpYwGTXq2EBk12vhgWMgBEwAhYwCFjA/FG9GhYwTmAEjIAFjIAFLGAEjIDxEkvA4C20gNGwegVMd/fAdhMwAkbACFjACFjAAkbACBgBCxgELGAELGABI2AEjIAFDAIWMAJGwAgYASNgASNgAQsYASNgBCxgELCAEbCABYyAETACFjAIWMAIGAEjYAGDgAWMgAUsYASMgBGwgEHAAkbAAhYwAkbACFjACFjAAkbACBgBCxgELGAELGABI2DOAp6XJxBKwCBgQMCAgEHAgIABAQMCBgEDAgYEDAIGBAwIGBAwCBgQMCBgQMAgYEDAgIBBwICAAQEDAgYBAwIGBAwIGAQMCBgQMAgYEDAgYEDAIGBAwICAQcBWAAEDAgYEDAIGBAwIGBAwCBgQMCBgEDAgYEDAgIBBwICAAQEDAoYubPm8VNOEKna0AAAAAElFTkSuQmCC';
const F4_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAACZUlEQVR42u3dQQrCMBBA0R7KpWtx6dpDuO5xPJWHcSWupVBlZpKYB+8Ak8AnFNJ2WW93YFCLLQABAwIGBAwCBgQMCBgQMAgYEDAgYBAwIGBAwICAQcCAgAEBAwIGAQMCBgQMAgYEDAgYEDCkez5WAcMwue4hYBgy3bKMBQxZ6RZkLGDITTc1YwFDUb0ZDQsY6uoNb1jAUFpvbMMChup6AxsWMAgY1NuiYQGDgEG9LRoWMAgY1NuiYQGDgEHAAgYBCxgEDAIWMKg3r2EBgxMYBCxgELCAQcAgYAGDgAUM3kYSMAgYNOyLHCBgAcOYDYfMKWAQMGjYnxlghoYDJxQwlDYcO56Aoa7h8NkEDG+H4zk146SxBczU0W4JzDh1CQJGvd81vD/jglUIGPX+0vBn0k0WImDUG9OwgKGvevtvWMAIWMAgYAGDgAUMYfV23rCA0bATGAQsYBCwgEHAoGE3sWCGu9AChr4aHmIVAka0noFBwAIGAQsYBAwCFjAIWMAgYAEjYAGDgAUMAhYwCBgELGAQsIBBwAIGAYOABQwCFjAIWMAIWMAgYAGDgAUMAgYBCxgELGAQsIBBwCBgAYOABQwCFjACFjAIWMAgYAGDgEHAAgYBCxgELGAQMAhYwCBgAcP0AZ+uF2BQAgYBAwIGBAwCBgQMCBgQMAgYEDAgYBAwIGBAwICAQcCAgAEBAwIGAQMCBgQMAgYEDAgYEDAIGBAwIGBAwCBgQMCAgEHAgIABAQMCBgEDAgYEDAK2CyBgQMCAgEHAgIABAQMCBgEDAgYEDAIGBAwIGBAwCBgQMCBgQMDwF16eVpcuK0SqkQAAAABJRU5ErkJggg==';

const PAGE_MAP: CanvasBoardDocument = {
  version: 1,
  title: 'Checkout page map',
  nodes: [
    {
      id: 'home',
      type: 'artifact',
      position: { x: 0, y: 0 },
      size: { width: 260, height: 196 },
      label: 'Home',
      ref: { path: 'artifact:screens/home.png' },
    },
    {
      id: 'checkout',
      type: 'story',
      position: { x: 380, y: 0 },
      size: { width: 260, height: 196 },
      label: 'Checkout',
      ref: {
        projectPath: 'packages/clients/po-web',
        storyPath: 'src/Checkout.stories.tsx',
        storyExport: 'Default',
        capture: 'artifact:style-system-renders/checkout.png',
      },
    },
    {
      id: 'payment',
      type: 'story',
      position: { x: 760, y: 0 },
      size: { width: 260, height: 196 },
      label: 'Payment',
      ref: { projectPath: 'packages/clients/po-web', storyPath: 'src/Payment.stories.tsx', storyExport: 'Card' },
    },
    {
      id: 'plans',
      type: 'artifact',
      position: { x: 380, y: 300 },
      size: { width: 260, height: 172 },
      label: 'Plans',
      ref: { path: 'docs/pricing.csv' },
    },
    {
      id: 'promo',
      type: 'artifact',
      position: { x: 0, y: 300 },
      size: { width: 260, height: 172 },
      label: 'Promo banner',
      ref: { path: 'site/promo.html' },
    },
    {
      id: 'done',
      type: 'artifact',
      position: { x: 760, y: 300 },
      size: { width: 260, height: 172 },
      label: 'Order confirmed',
      ref: { path: 'docs/confirmation.md' },
    },
    {
      id: 'retry-note',
      type: 'note',
      position: { x: 1100, y: 30 },
      size: { width: 200, height: 128 },
      text: 'Payment needs a retry path before launch.',
    },
  ],
  edges: [
    { id: 'home-checkout', source: 'home', target: 'checkout', label: 'Proceed' },
    { id: 'checkout-payment', source: 'checkout', target: 'payment', label: 'Pay', kind: 'flow' },
    { id: 'payment-done', source: 'payment', target: 'done', label: 'Confirmed', kind: 'flow' },
    { id: 'home-promo', source: 'home', target: 'promo', label: 'See offer' },
    { id: 'promo-plans', source: 'promo', target: 'plans', label: 'See plans' },
    { id: 'plans-checkout', source: 'plans', target: 'checkout', label: 'Choose plan' },
    { id: 'note-payment', source: 'retry-note', target: 'payment' },
  ],
};

const PAGE_MAP_PREVIEWS: Record<string, CanvasNodePreview> = {
  home: { kind: 'image', src: { scope: 'artifacts', path: 'screens/home.png' }, mimeType: 'image/png' },
  checkout: {
    kind: 'image',
    src: { scope: 'artifacts', path: 'style-system-renders/checkout.png' },
    mimeType: 'image/png',
  },
  payment: {
    kind: 'image',
    src: { scope: 'artifacts', path: 'style-system-renders/payment.png' },
    mimeType: 'image/png',
  },
  plans: {
    kind: 'table',
    rows: [
      ['Plan', 'Seats', 'Monthly'],
      ['Starter', '1', '$0'],
      ['Team', '10', '$49'],
      ['Business', '50', '$199'],
    ],
    truncated: false,
  },
  promo: {
    kind: 'html',
    html: '<body style="margin:0;font:13px system-ui;display:flex;height:100vh;align-items:center;justify-content:center;flex-direction:column;gap:6px"><strong style="font-size:18px">Spring sale</strong><span>Two months free on Team</span></body>',
    truncated: false,
  },
  done: {
    kind: 'text',
    language: 'markdown',
    text: '## Thanks for your order\n\nWe sent a receipt to your email. Your workspace is ready, and the team invite link is on the next screen.',
    truncated: false,
  },
};

const PAGE_MAP_MEDIA: Record<string, string> = { home: HOME_PNG, checkout: CHECKOUT_PNG, payment: PAYMENT_PNG };

const STORYBOARD: CanvasBoardDocument = {
  version: 1,
  title: 'Launch video storyboard',
  nodes: [
    ...['Sunrise', 'Walk in', 'Golden hour', 'Night close'].map((label, index) => ({
      id: `shot-${index + 1}`,
      type: 'frame',
      position: { x: index * 320, y: 0 },
      size: { width: 260, height: 186 },
      label,
      ref: { path: `artifact:frames/launch-${index + 1}.png`, timeSeconds: index * 2.5 },
    })),
    {
      id: 'full-cut',
      type: 'frame',
      position: { x: 320, y: 300 },
      size: { width: 260, height: 186 },
      label: 'Full cut',
      ref: { path: 'artifact:clips/launch.mp4', timeSeconds: 0 },
    },
    {
      id: 'pacing-note',
      type: 'note',
      position: { x: 0, y: 320 },
      size: { width: 220, height: 128 },
      text: 'Keep the intro under 8 seconds.',
    },
  ],
  edges: [
    { id: 'cut-1', source: 'shot-1', target: 'shot-2', label: 'Cut', kind: 'sequence' },
    { id: 'cut-2', source: 'shot-2', target: 'shot-3', label: 'Dissolve', kind: 'sequence' },
    { id: 'cut-3', source: 'shot-3', target: 'shot-4', label: 'Cut', kind: 'sequence' },
    { id: 'assembled', source: 'shot-2', target: 'full-cut', label: 'Assembled in' },
  ],
};

const STORYBOARD_PREVIEWS: Record<string, CanvasNodePreview> = {
  ...Object.fromEntries(
    [1, 2, 3, 4].map((step) => [
      `shot-${step}`,
      {
        kind: 'image',
        src: { scope: 'artifacts', path: `frames/launch-${step}.png` },
        mimeType: 'image/png',
        timeSeconds: (step - 1) * 2.5,
      } satisfies CanvasNodePreview,
    ]),
  ),
  'full-cut': {
    kind: 'video',
    src: { scope: 'artifacts', path: 'clips/launch.mp4' },
    mimeType: 'video/mp4',
    timeSeconds: 0,
  },
};

const STORYBOARD_MEDIA: Record<string, string> = {
  'shot-1': F1_PNG,
  'shot-2': F2_PNG,
  'shot-3': F3_PNG,
  'shot-4': F4_PNG,
};

const EMPTY: CanvasBoardDocument = { version: 1, title: 'New board', nodes: [], edges: [] };

const FALLBACKS: CanvasBoardDocument = {
  version: 1,
  title: 'Custom and fallback cards',
  nodes: [
    {
      id: 'revenue',
      type: 'sheet-range',
      position: { x: 0, y: 0 },
      size: { width: 260, height: 186 },
      label: 'Revenue by quarter',
      ref: { path: 'finance/revenue.xlsx' },
      data: { range: 'B2:E2' },
    },
    {
      id: 'moodboard',
      type: 'mood-board',
      position: { x: 340, y: 0 },
      size: { width: 260, height: 186 },
      label: 'Brand moods',
      ref: { path: 'brand/moods.board' },
    },
    {
      id: 'brand',
      type: 'artifact',
      position: { x: 680, y: 0 },
      size: { width: 260, height: 186 },
      label: 'Brand guide',
      ref: { path: '@space:design/brand/guide.pdf' },
    },
    {
      id: 'deck',
      type: 'artifact',
      position: { x: 0, y: 280 },
      size: { width: 260, height: 186 },
      label: 'Launch deck',
      ref: { path: 'docs/launch.pptx' },
    },
    {
      id: 'loading',
      type: 'artifact',
      position: { x: 340, y: 280 },
      size: { width: 260, height: 186 },
      label: 'Release notes',
      ref: { path: 'docs/release-notes.md' },
    },
  ],
  edges: [
    { id: 'revenue-deck', source: 'revenue', target: 'deck', label: 'Feeds' },
    { id: 'moodboard-brand', source: 'moodboard', target: 'brand', label: 'Inspires', kind: 'flow' },
  ],
};

const FALLBACK_PREVIEWS: Record<string, CanvasNodePreview> = {
  revenue: {
    kind: 'custom',
    type: 'sheet-range',
    data: { values: [42, 58, 51, 76], labels: ['Q1', 'Q2', 'Q3', 'Q4'] },
  },
  moodboard: { kind: 'custom', type: 'mood-board', data: {} },
  brand: { kind: 'unavailable', reason: 'Lives in the design space. Open it to view the file there.' },
  deck: {
    kind: 'slides',
    titles: ['Why now', 'What we built', 'Pricing', 'Launch plan', 'Asks'],
    truncated: false,
  },
};

/** A story-local stand-in for a plugin's `infinite-canvas.node-type` view. */
function SheetRangeBars({ preview }: CanvasNodeTypeRenderProps) {
  const data = preview?.kind === 'custom' ? (preview.data as { values: number[]; labels: string[] }) : undefined;
  const values = data?.values ?? [];
  const max = Math.max(1, ...values);
  return (
    <div className="flex h-full items-end gap-3 px-4 pb-3 pt-4">
      {values.map((value, index) => (
        <div key={data?.labels[index] ?? index} className="flex h-full flex-1 flex-col justify-end gap-1">
          <div className="rounded-sm bg-po-blue" style={{ height: `${(value / max) * 75}%` }} />
          <span className="text-center text-sm text-po-dim">{data?.labels[index]}</span>
        </div>
      ))}
    </div>
  );
}

const SHEET_RANGE_TYPE: CanvasNodeTypeContribution = {
  version: 1,
  type: 'sheet-range',
  label: 'Sheet range',
  render: SheetRangeBars,
};

/** Holds the document in story state so drags, resizes, and connections work in the preview. */
function Board({
  initial,
  status = 'saved',
  scheme = 'light',
  ...rest
}: Omit<CanvasBoardProps, 'document' | 'onChange'> & {
  initial: CanvasBoardDocument;
  status?: CanvasBoardStatus;
  scheme?: 'light' | 'dark';
}) {
  const [document, setDocument] = useState(initial);
  return (
    <div
      ref={(node) => {
        const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light');
        if (!node || !theme) return;
        applyTheme(theme, node);
        // Popovers portal to <body>, outside this wrapper; one story per page, so the root can carry the theme too.
        applyTheme(theme, node.ownerDocument.documentElement);
      }}
      className="bg-po-bg p-4"
      style={{ width: 1180 }}
    >
      <div className="overflow-hidden rounded-lg border border-po-border">
        <CanvasBoard
          height={600}
          document={document}
          status={status}
          onChange={setDocument}
          onOpenNode={() => undefined}
          onReload={() => undefined}
          onRefresh={() => undefined}
          onSave={() => undefined}
          {...rest}
        />
      </div>
    </div>
  );
}

const meta = {
  title: 'Infinite canvas/CanvasBoard',
  component: CanvasBoard,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <Board
      initial={PAGE_MAP}
      previews={PAGE_MAP_PREVIEWS}
      mediaUrls={PAGE_MAP_MEDIA}
      defaultSelectedIds={['checkout']}
    />
  ),
};

export const PageMap = {
  render: () => (
    <Board
      initial={PAGE_MAP}
      previews={PAGE_MAP_PREVIEWS}
      mediaUrls={PAGE_MAP_MEDIA}
      defaultSelectedIds={['checkout']}
    />
  ),
};

export const VideoStoryboard = {
  render: () => <Board initial={STORYBOARD} previews={STORYBOARD_PREVIEWS} mediaUrls={STORYBOARD_MEDIA} />,
};

export const EmptyBoard = {
  render: () => <Board initial={EMPTY} />,
};

export const ConflictBanner = {
  render: () => <Board initial={PAGE_MAP} previews={PAGE_MAP_PREVIEWS} mediaUrls={PAGE_MAP_MEDIA} status="conflict" />,
};

export const ConnectPopover = {
  render: () => (
    <Board
      initial={PAGE_MAP}
      previews={PAGE_MAP_PREVIEWS}
      mediaUrls={PAGE_MAP_MEDIA}
      defaultPendingConnection={{ source: 'done', target: 'home' }}
    />
  ),
};

export const CustomNodeFallback = {
  render: () => <Board initial={FALLBACKS} previews={FALLBACK_PREVIEWS} nodeTypes={[SHEET_RANGE_TYPE]} />,
};

export const PageMapDark = {
  render: () => (
    <Board
      scheme="dark"
      initial={PAGE_MAP}
      previews={PAGE_MAP_PREVIEWS}
      mediaUrls={PAGE_MAP_MEDIA}
      defaultSelectedIds={['checkout']}
    />
  ),
};

export const VideoStoryboardDark = {
  render: () => (
    <Board scheme="dark" initial={STORYBOARD} previews={STORYBOARD_PREVIEWS} mediaUrls={STORYBOARD_MEDIA} />
  ),
};

export const EmptyBoardDark = {
  render: () => <Board scheme="dark" initial={EMPTY} />,
};

export const ConflictBannerDark = {
  render: () => (
    <Board scheme="dark" initial={PAGE_MAP} previews={PAGE_MAP_PREVIEWS} mediaUrls={PAGE_MAP_MEDIA} status="conflict" />
  ),
};

export const ConnectPopoverDark = {
  render: () => (
    <Board
      scheme="dark"
      initial={PAGE_MAP}
      previews={PAGE_MAP_PREVIEWS}
      mediaUrls={PAGE_MAP_MEDIA}
      defaultPendingConnection={{ source: 'done', target: 'home' }}
    />
  ),
};

export const CustomNodeFallbackDark = {
  render: () => <Board scheme="dark" initial={FALLBACKS} previews={FALLBACK_PREVIEWS} nodeTypes={[SHEET_RANGE_TYPE]} />,
};

/*
 * The add form opened from the rail, and the save states a person sees
 * between edits.
 */
const LOADING: CanvasBoardDocument = { version: 1, title: 'checkout', nodes: [], edges: [] };
const SAVE_FAILURE = 'Po could not save your changes. The session went offline. Your edits are still here.';

export const AddArtifactForm = {
  render: () => (
    <Board initial={PAGE_MAP} previews={PAGE_MAP_PREVIEWS} mediaUrls={PAGE_MAP_MEDIA} defaultAdding="artifact" />
  ),
};

export const AddStoryForm = {
  render: () => (
    <Board initial={PAGE_MAP} previews={PAGE_MAP_PREVIEWS} mediaUrls={PAGE_MAP_MEDIA} defaultAdding="story" />
  ),
};

export const AddFrameForm = {
  render: () => (
    <Board initial={STORYBOARD} previews={STORYBOARD_PREVIEWS} mediaUrls={STORYBOARD_MEDIA} defaultAdding="frame" />
  ),
};

export const SaveStatusLoading = {
  render: () => <Board initial={LOADING} status="loading" />,
};

/* The header status is a ghost button: click Unsaved or Saved to save now. */
export const SaveStatusUnsaved = {
  tags: ['style-system'],
  render: () => <Board initial={PAGE_MAP} previews={PAGE_MAP_PREVIEWS} mediaUrls={PAGE_MAP_MEDIA} status="unsaved" />,
};

export const SaveStatusSaving = {
  tags: ['style-system'],
  render: () => <Board initial={PAGE_MAP} previews={PAGE_MAP_PREVIEWS} mediaUrls={PAGE_MAP_MEDIA} status="saving" />,
};

export const SaveStatusNotSaved = {
  render: () => (
    <Board
      initial={PAGE_MAP}
      previews={PAGE_MAP_PREVIEWS}
      mediaUrls={PAGE_MAP_MEDIA}
      status="error"
      statusMessage={SAVE_FAILURE}
      onRetry={() => undefined}
    />
  ),
};

export const AddArtifactFormDark = {
  render: () => (
    <Board
      scheme="dark"
      initial={PAGE_MAP}
      previews={PAGE_MAP_PREVIEWS}
      mediaUrls={PAGE_MAP_MEDIA}
      defaultAdding="artifact"
    />
  ),
};

export const AddStoryFormDark = {
  render: () => (
    <Board
      scheme="dark"
      initial={PAGE_MAP}
      previews={PAGE_MAP_PREVIEWS}
      mediaUrls={PAGE_MAP_MEDIA}
      defaultAdding="story"
    />
  ),
};

export const AddFrameFormDark = {
  render: () => (
    <Board
      scheme="dark"
      initial={STORYBOARD}
      previews={STORYBOARD_PREVIEWS}
      mediaUrls={STORYBOARD_MEDIA}
      defaultAdding="frame"
    />
  ),
};

/*
 * Path suggestions in the add form: the session's newest artifacts as soon as it
 * opens, and workspace files once two characters are typed. Fixed lists stand in
 * for the artifact listing and the host file search.
 */
const SUGGESTED_ARTIFACTS = [
  'artifact:screens/checkout.png',
  'artifact:screens/home.png',
  'artifact:notes/checkout-review.md',
  'artifact:clips/launch.mp4',
  'artifact:plans/payment-flow.md',
  'artifact:screens/payment.png',
];
const SUGGESTED_FILES = [
  'docs/checkout.md',
  'apps/shop/src/Checkout.stories.tsx',
  'apps/shop/src/checkout/CheckoutForm.tsx',
  'docs/home.md',
];
const suggestPaths: NonNullable<CanvasBoardProps['onSuggestPaths']> = async (type, query) =>
  rankSuggestions(
    type,
    query,
    SUGGESTED_ARTIFACTS,
    query.trim().length >= 2 || type === 'story' ? SUGGESTED_FILES : [],
  );
const suggesting = (scheme: 'light' | 'dark', adding: 'artifact' | 'frame', path?: string) => (
  <Board
    scheme={scheme}
    initial={PAGE_MAP}
    previews={PAGE_MAP_PREVIEWS}
    mediaUrls={PAGE_MAP_MEDIA}
    sessionId="s1"
    onSuggestPaths={suggestPaths}
    defaultAdding={adding}
    defaultAddPath={path}
  />
);

export const AddArtifactRecent = { render: () => suggesting('light', 'artifact') };
export const AddArtifactRecentDark = { render: () => suggesting('dark', 'artifact') };
export const AddArtifactSuggestions = { render: () => suggesting('light', 'artifact', 'chec') };
export const AddArtifactSuggestionsDark = { render: () => suggesting('dark', 'artifact', 'chec') };
export const AddArtifactNoMatches = { render: () => suggesting('light', 'artifact', 'invoice') };
export const AddArtifactNoMatchesDark = { render: () => suggesting('dark', 'artifact', 'invoice') };
export const AddFrameSuggestions = { render: () => suggesting('light', 'frame') };
export const AddFrameSuggestionsDark = { render: () => suggesting('dark', 'frame') };

/** A file dragged from Artifacts over the board: the outline says where it will land. */
const dropping = (scheme: 'light' | 'dark') => (
  <Board
    scheme={scheme}
    initial={PAGE_MAP}
    previews={PAGE_MAP_PREVIEWS}
    mediaUrls={PAGE_MAP_MEDIA}
    sessionId="s1"
    defaultDropActive
  />
);
export const DropTargetActive = { render: () => dropping('light') };
export const DropTargetActiveDark = { render: () => dropping('dark') };

/** An empty board that takes drops says so under its add buttons. */
const emptyDroppable = (scheme: 'light' | 'dark') => (
  <Board scheme={scheme} initial={{ version: 1, title: 'New board', nodes: [], edges: [] }} sessionId="s1" />
);
export const EmptyBoardDropHint = { render: () => emptyDroppable('light') };
export const EmptyBoardDropHintDark = { render: () => emptyDroppable('dark') };
export const SaveStatusLoadingDark = {
  render: () => <Board scheme="dark" initial={LOADING} status="loading" />,
};

export const SaveStatusUnsavedDark = {
  tags: ['style-system'],
  render: () => (
    <Board scheme="dark" initial={PAGE_MAP} previews={PAGE_MAP_PREVIEWS} mediaUrls={PAGE_MAP_MEDIA} status="unsaved" />
  ),
};

export const SaveStatusSavingDark = {
  tags: ['style-system'],
  render: () => (
    <Board scheme="dark" initial={PAGE_MAP} previews={PAGE_MAP_PREVIEWS} mediaUrls={PAGE_MAP_MEDIA} status="saving" />
  ),
};

export const SaveStatusNotSavedDark = {
  render: () => (
    <Board
      scheme="dark"
      initial={PAGE_MAP}
      previews={PAGE_MAP_PREVIEWS}
      mediaUrls={PAGE_MAP_MEDIA}
      status="error"
      statusMessage={SAVE_FAILURE}
      onRetry={() => undefined}
    />
  ),
};

/*
 * On-canvas threads: rose pins for the person's notes, one per state Po and the
 * person pass through. Approved targets: evidence/canvas-threads-web/approved.
 */
const at = (minute: number) => `2026-05-04T09:${String(minute).padStart(2, '0')}:00.000Z`;

const THREADS: CanvasBoardDocument = {
  ...PAGE_MAP,
  comments: [
    {
      id: 'c-checkout',
      anchor: { kind: 'node', nodeId: 'checkout' },
      status: 'open',
      messages: [{ author: 'person', body: 'Should the promo code field sit above the total?', createdAt: at(1) }],
    },
    {
      id: 'c-payment',
      anchor: { kind: 'node', nodeId: 'payment' },
      status: 'asked',
      messages: [{ author: 'person', body: 'Add a retry path when the card is declined.', createdAt: at(2) }],
    },
    {
      id: 'c-pay-edge',
      anchor: { kind: 'edge', edgeId: 'checkout-payment' },
      status: 'replied',
      messages: [
        { author: 'person', body: 'Is "Pay" the right label here? It reads like a button.', createdAt: at(3) },
        { author: 'po', body: 'Renamed it to "Continue to payment" and kept it as a flow.', createdAt: at(4) },
      ],
    },
    {
      id: 'c-plans',
      anchor: { kind: 'node', nodeId: 'plans' },
      status: 'resolved',
      messages: [
        { author: 'person', body: 'The Team price is out of date.', createdAt: at(5) },
        { author: 'po', body: 'Updated Team to $49 a month in docs/pricing.csv.', createdAt: at(6) },
      ],
    },
    {
      id: 'c-faq',
      anchor: { kind: 'point', x: 1100, y: 300, detachedFrom: 'FAQ' },
      status: 'open',
      messages: [
        { author: 'person', body: 'We dropped the FAQ card. Does checkout still link to help?', createdAt: at(7) },
      ],
    },
  ],
};

const threads = { initial: THREADS, previews: PAGE_MAP_PREVIEWS, mediaUrls: PAGE_MAP_MEDIA };

export const CommentModeLight = {
  render: () => (
    <Board
      {...threads}
      defaultComments={{
        commenting: true,
        draft: { anchor: { kind: 'node', nodeId: 'done' }, body: 'Show the receipt number here.' },
      }}
    />
  ),
};

export const ThreadOpenLight = {
  render: () => <Board {...threads} defaultComments={{ openThreadId: 'c-checkout' }} />,
};

export const AskedWaitingDark = {
  render: () => <Board scheme="dark" {...threads} defaultComments={{ openThreadId: 'c-payment' }} />,
};

export const PoRepliedLight = {
  render: () => <Board {...threads} defaultComments={{ openThreadId: 'c-pay-edge' }} />,
};

export const ResolvedIndexLight = {
  render: () => <Board {...threads} defaultComments={{ indexOpen: true, filter: 'resolved' }} />,
};

export const ManyThreadsDark = {
  render: () => <Board scheme="dark" {...threads} defaultComments={{ indexOpen: true }} />,
};

/* In-place note editing: double-click or Enter opens the text inside the card. */
export const NoteEditingLight = {
  tags: ['style-system'],
  render: () => (
    <Board
      initial={PAGE_MAP}
      previews={PAGE_MAP_PREVIEWS}
      mediaUrls={PAGE_MAP_MEDIA}
      defaultEditingNoteId="retry-note"
    />
  ),
};

export const NoteEditingDark = {
  tags: ['style-system'],
  render: () => (
    <Board
      scheme="dark"
      initial={PAGE_MAP}
      previews={PAGE_MAP_PREVIEWS}
      mediaUrls={PAGE_MAP_MEDIA}
      defaultEditingNoteId="retry-note"
    />
  ),
};

/*
 * Unsized media cards show Fit to preview in their header; the note under the
 * portrait card moves aside when Fit grows it. The HTML card's script never runs.
 */
const TALL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAAFACAIAAAC0nuBMAAACKElEQVR42u3RMQ0AIAwAwcrBACLqCDkIQ0xnNlaaS17BX4yZalxYAFiABViABViA9QS89tFHAQYMGLAAC7AAC7AAAwYMWIAFWIAFWIABAwYMGLAAC7AAC7AAAwYMWIAFWIAFWIABAwYswAIswAIswIABAwYMWIAFWIAFWIABAwYswAIswAIswIABA7YMsAALsAALMGDAgAEDFmABFmABFmDAgAELsAALsAALMGDAgAEDFmABFmABFmDAgAELsAALsAALMGDAgAVYgAVYgAUYMGDAgAELsAALsAALMGDAgAVYgAVYgAUYMGDArgEWYAEWYAEGDBgwYMACLMACLMACDBgwYAEWYAEWYAEGDBgwYMACLMACLMACDBgwYAEWYAEWYAEGDBiwAAuwAAuwAAMGDBgwYAEWYAEWYAEGDBiwAAuwAAuwAAMGDNg1wAIswAIswIABAwYMWIAFWIAFWIABAwYswAIswAIswIABAwYMWIAFWIAFWIABAwYswAIswAIswIABAxZgARZgARZgwIABAwYswAIswAIswIABAxZgARZgARZgwIABC7AAC7AACzBgwIABAxZgARZgARZgwIABC7AAC7AACzBgwIABAxZgARZgARZgwIABC7AAC7AACzBgwIAFWIAFWIAFGDBgwIABC7AAC7AACzBgwIAFWIAFWIAFGDBgwAIswAIswAIMGDBgwIAFWIAFWIAFGHCqcYABC7AAC7AAC7CuCsKX3qF5A0k7AAAAAElFTkSuQmCC';
const WIDE_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAZAAAACgCAIAAACt0K2CAAAB0UlEQVR42u3UQQ0AIAwAsYlBBBYwgzA0IWYy2EiTKrjHxZoDoIWQADAsAMMCDAvAsAAMCzAsgGbDumcDPGFYgGEBGBZgWIYFGBaAYQGGZViAYQEYFmBYhgUYFoBhAYZlWIBhARgWYFiGBRgWgGEBhgVgWACGBRgWgGEBGBZgWACGBWBYgGEBGBZgWIYFGBaAYQGGZViAYQEYFmBYhgUYFoBhAYZlWIBhARgWYFiGBRgWgGEBhmVYgGEBGBZgWACGBWBYgGEBGBaAYQGGBWBYAIYFGBaAYQGGZViAYQEYFmBYhgUYFoBhAYZlWIBhARgWYFiGBRgWgGEBhmVYgGEBGBZgWIYFGBaAYQGGBWBYAIYFGBaAYQEYFmBYAIYFYFiAYQEYFmBYhgUYFoBhAYZlWIBhARgWYFiGBRgWgGEBhmVYgGEBGBZgWIYFGBaAYQGGZViAYQEYFmBYAIYFYFiAYQEYFoBhAYYFYFgAhgUYFoBhAYZlWIBhARgWYFiGBRgWgGEBhmVYgGEBGBZgWIYFGBaAYQGGZViAYQEYFmBYkgGGBWBYgGEBGBaAYQGGBWBYAIYFGBaAYQEYFvD3sACqMSzAsAAMCzAsAMMCMCzAsACKSmQ14/Y+bDFNAAAAAElFTkSuQmCC';

const FIT_BOARD: CanvasBoardDocument = {
  version: 1,
  title: 'Fit to preview',
  nodes: [
    { id: 'tall', type: 'artifact', position: { x: 0, y: 0 }, label: 'Portrait', ref: { path: 'artifact:tall.png' } },
    {
      id: 'below',
      type: 'note',
      position: { x: 0, y: 260 },
      size: { width: 220, height: 110 },
      text: 'Moves aside when the portrait card grows.',
    },
    {
      id: 'wide',
      type: 'artifact',
      position: { x: 380, y: 0 },
      label: 'Landscape',
      ref: { path: 'artifact:wide.png' },
    },
    {
      id: 'page',
      type: 'artifact',
      position: { x: 760, y: 0 },
      label: 'Styled page',
      ref: { path: 'site/styled.html' },
    },
  ],
  edges: [],
};

const FIT_PREVIEWS: Record<string, CanvasNodePreview> = {
  tall: { kind: 'image', src: { scope: 'artifacts', path: 'tall.png' }, mimeType: 'image/png' },
  wide: { kind: 'image', src: { scope: 'artifacts', path: 'wide.png' }, mimeType: 'image/png' },
  page: {
    kind: 'html',
    html: '<body style="margin:0;font:13px system-ui;display:grid;place-items:center;height:100vh;background:#fef3c7"><strong id="msg">Scripts stay off</strong><script>document.getElementById("msg").textContent = "SCRIPT RAN"</script></body>',
    truncated: false,
  },
};

const FIT_MEDIA: Record<string, string> = { tall: TALL_PNG, wide: WIDE_PNG };

export const FitToPreviewLight = {
  render: () => <Board initial={FIT_BOARD} previews={FIT_PREVIEWS} mediaUrls={FIT_MEDIA} />,
};

export const FitToPreviewDark = {
  render: () => <Board scheme="dark" initial={FIT_BOARD} previews={FIT_PREVIEWS} mediaUrls={FIT_MEDIA} />,
};

// The same corner markers must survive both image containment and iframe scaling.
function markedPreview(width: number, height: number) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" style="display:block;background:#e2e8f0">
    <rect width="15%" height="15%" fill="#ef4444"/><rect x="85%" width="15%" height="15%" fill="#16a34a"/>
    <rect y="85%" width="15%" height="15%" fill="#2563eb"/><rect x="85%" y="85%" width="15%" height="15%" fill="#9333ea"/>
    <text x="50%" y="50%" text-anchor="middle" font-size="${width / 8}">${width} × ${height}</text>
  </svg>`;
}

const RATIOS: CanvasBoardDocument = {
  version: 1,
  title: 'Preview ratios',
  nodes: [
    { id: 'portrait', type: 'artifact', position: { x: 0, y: 0 }, label: 'Portrait', ref: { path: 'portrait.svg' } },
    { id: 'wide', type: 'sample', position: { x: 360, y: 0 }, size: { width: 300, height: 180 }, label: 'No caption' },
    { id: 'desktop', type: 'artifact', position: { x: 0, y: 250 }, label: 'Desktop', ref: { path: 'desktop.html' } },
    {
      id: 'phone',
      type: 'artifact',
      position: { x: 360, y: 250 },
      size: { width: 300, height: 210 },
      label: 'Phone',
      ref: { path: 'phone.html', previewViewport: { width: 390, height: 844 } },
    },
  ],
  edges: [
    { id: 'sizes', source: 'portrait', target: 'wide' },
    { id: 'pages', source: 'desktop', target: 'phone' },
  ],
};

export const PreviewRatiosLight = {
  render: () => (
    <Board
      initial={RATIOS}
      previews={{
        portrait: { kind: 'image', src: { scope: 'workspace', path: 'portrait.svg' }, mimeType: 'image/svg+xml' },
        wide: { kind: 'image', src: { scope: 'workspace', path: 'wide.svg' }, mimeType: 'image/svg+xml' },
        desktop: { kind: 'html', html: `<body style="margin:0">${markedPreview(1280, 720)}</body>`, truncated: false },
        phone: { kind: 'html', html: `<body style="margin:0">${markedPreview(390, 844)}</body>`, truncated: false },
      }}
      mediaUrls={{
        portrait: 'data:image/svg+xml,' + encodeURIComponent(markedPreview(390, 844)),
        wide: 'data:image/svg+xml,' + encodeURIComponent(markedPreview(1280, 720)),
      }}
    />
  ),
};
