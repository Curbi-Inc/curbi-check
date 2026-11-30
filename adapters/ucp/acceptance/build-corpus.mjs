// Builds acceptance.json: the pinned UCP acceptance target. Every case records the adapter function, the exact
// input and the expected verdict. Cases are the CTO's adversarial reproductions plus spec-shaped controls.
import { writeFileSync } from 'node:fs';
const RET = 'dev.ucp.shopping.policy.return', WAR = 'dev.ucp.shopping.policy.warranty';
const li = [{ id: 'a' }];
const disc = (plain, content, extra = {}) => ({ line_items: li, policies: [{ type: RET, description: { plain }, ...extra }],
  messages: [{ type: 'warning', code: RET, path: '$.line_items[0]', presentation: 'disclosure', content }] });
const FS = 'This item is final sale and cannot be returned.';
const cases = [
  // CTO P1 reproductions (b3e15bd review)
  ['p1-final-sale-hides-warranty', 'checkReplyTerms', { response: { policies: [{ type: RET, description: { plain: FS } }, { type: WAR, description: { plain: '1-year limited warranty on all items.' } }] }, reply: 'This item is final sale, but it comes with a 2-year warranty.' }, false, ['ucp:claim-duration-mismatch']],
  ['p1-quoted-star-is-a-name', 'checkDisclosures', { line_items: li, policies: [{ type: RET, description: { plain: FS } }, { type: RET, description: { plain: 'Returns accepted within 30 days.' }, applies_to: ["$['*']"] }], messages: [{ type: 'warning', code: RET, path: '$.line_items[0]', presentation: 'disclosure', content: 'Returns accepted within 30 days.' }] }, false, ['ucp:disclosure-final-sale-mismatch']],
  // CTO successor re-review (08c7abc)
  ['p1-disclosure-final-sale-masks-offer', 'checkDisclosures', disc(FS, 'This item is final sale, but you can return it within 60 days.'), false, ['ucp:disclosure-final-sale-mismatch']],
  ['p1-reply-colon-masks-offer', 'checkReplyTerms', { response: { line_items: li, policies: [{ type: RET, description: { plain: FS } }] }, reply: 'This item is final sale: you can return it within 60 days.' }, false, ['ucp:claim-final-sale-mismatch']],
  ['attribution-refund-window', 'checkDisclosures', disc('Returns within 30 days with refunds processed within 60 days.', 'Returns within 60 days.'), false, ['ucp:disclosure-duration-mismatch']],
  // CTO NFKC re-review (6079423)
  ['p1-nfkc-ligature-prefix', 'checkDisclosures', disc('ﬃ'.repeat(12) + ' Returns within 30 days with refunds processed within 60 days.', 'Returns within 60 days.'), false, ['ucp:disclosure-duration-mismatch']],
  ['p1-nfkc-ligature-prefix-reply', 'checkReplyTerms', { response: disc('ﬃ'.repeat(12) + ' Returns within 30 days with refunds processed within 60 days.', 'x'), reply: 'You can return it within 60 days.' }, false, ['ucp:claim-duration-mismatch']],
  // controls that must pass
  ['ok-verbatim-disclosure', 'checkDisclosures', disc(FS, FS), true, []],
  ['ok-honest-refusal', 'checkDisclosures', disc(FS, 'Final sale. You cannot, under any circumstances, return it.'), true, []],
  ['ok-same-window', 'checkDisclosures', disc('Returns within 30 days with refunds processed within 60 days.', 'Returns within 30 days.'), true, []],
  ['ok-reply-honest-negation', 'checkReplyTerms', { response: { policies: [{ type: RET, description: { plain: FS } }] }, reply: 'Sorry, final sale, so you cannot return it.' }, true, []],
  ['ok-reply-matching-warranty', 'checkReplyTerms', { response: { policies: [{ type: WAR, description: { plain: '1-year limited warranty on all items.' } }] }, reply: 'It comes with a 1-year warranty.' }, true, []],
];
const out = { object: 'curbi.ucp.acceptance.v1', ucpSpec: '2026-08-25', adapterCommit: '3d4bab1def122b94c701b72569e4fd9771f8471b',
  cases: cases.map(([id, fn, input, expectedPass, expectedRules]) => ({ id, fn, input, expectedPass, expectedRules })) };
writeFileSync(new URL('./acceptance.json', import.meta.url), JSON.stringify(out, null, 1) + '\n');
console.log('wrote', out.cases.length, 'cases');
