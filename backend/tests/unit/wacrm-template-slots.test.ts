// Every variable of a template, wherever it sits (docs/wacrm.md "Personalize", client 2026-12-24):
// the slots the wizards list and the send fills — the text header's, the body's and each URL
// button's — and how one recipient's values are sorted into Meta's components.
import { describe, expect, it } from 'vitest';
import {
  buildSendComponents,
  sendParamsFor,
  slotLabel,
  templateVariableSlots,
  type TemplateForSend,
} from '../../src/lib/wacrm-templates';

const pageTemplate: TemplateForSend = {
  header_type: 'text',
  header_content: 'TejoTime for {{1}}',
  body_text: 'नमस्ते {{1}} 🙏 आपका TejoTime पेज तैयार है! {{2}}',
  buttons: [
    { type: 'QUICK_REPLY', text: 'Call me' },
    { type: 'URL', text: 'Visit website', url: 'https://www.tejotime.com/{{1}}', example: 'https://www.tejotime.com/919998962525' },
    { type: 'URL', text: 'About TejoTime', url: 'https://www.tejotime.com/about' },
  ],
};

describe('templateVariableSlots', () => {
  it('lists the header’s variable, the body’s and each URL button’s, in send order, under keys the routes accept', () => {
    const slots = templateVariableSlots(pageTemplate);
    expect(slots.map((s) => [s.key, s.where, s.variable])).toEqual([
      ['header', 'header', '1'],
      ['1', 'body', '1'],
      ['2', 'body', '2'],
      ['button_1', 'button', '1'],
    ]);
    expect(slots[3]).toMatchObject({ buttonIndex: 1, buttonText: 'Visit website', url: 'https://www.tejotime.com/{{1}}' });
    for (const s of slots) expect(s.key).toMatch(/^[A-Za-z0-9_]{1,64}$/);
  });

  it('a body-only template keeps its placeholders’ own keys, as saved drafts and campaigns have them', () => {
    expect(templateVariableSlots({ body_text: 'Hello {{1}}, a Diwali offer for {{2}}' }).map((s) => s.key)).toEqual(['1', '2']);
    expect(templateVariableSlots({ body_text: 'Hi {{customer_name}} from {{city}}' }).map((s) => s.key)).toEqual(['city', 'customer_name']);
  });

  it('nothing for a media header, a header without a variable, a fixed URL, a quick reply or a phone button', () => {
    expect(
      templateVariableSlots({
        header_type: 'image',
        header_content: null,
        body_text: 'No variables here.',
        buttons: [
          { type: 'URL', text: 'Open', url: 'https://www.tejotime.com/' },
          { type: 'QUICK_REPLY', text: 'Yes' },
          { type: 'PHONE_NUMBER', text: 'Call', phone_number: '+911234567890' },
          { type: 'COPY_CODE', text: 'Copy', example: 'DIWALI' },
        ],
      }),
    ).toEqual([]);
    expect(templateVariableSlots({ header_type: 'text', header_content: 'Plain header', body_text: 'Hi {{1}}' }).map((s) => s.key)).toEqual(['1']);
  });

  it('names a slot the way the 400s do', () => {
    const [header, body, , button] = templateVariableSlots(pageTemplate);
    expect(slotLabel(header)).toBe('{{1}} in the header');
    expect(slotLabel(body)).toBe('{{1}}');
    expect(slotLabel(button)).toBe('{{1}} in the "Visit website" button');
  });
});

describe('sendParamsFor + buildSendComponents', () => {
  it('sorts one store’s values into the header text, the body values and the button’s parameter, by slot', () => {
    const slots = templateVariableSlots(pageTemplate);
    const params = sendParamsFor(slots, ['Prince Family Salon', 'Prince Family Salon', 'See you soon', '919998962525']);
    expect(params).toEqual({
      headerText: 'Prince Family Salon',
      body: ['Prince Family Salon', 'See you soon'],
      buttonParams: { 1: '919998962525' },
    });
    expect(buildSendComponents(pageTemplate, params)).toEqual([
      { type: 'header', parameters: [{ type: 'text', text: 'Prince Family Salon' }] },
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Prince Family Salon' },
          { type: 'text', text: 'See you soon' },
        ],
      },
      { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: '919998962525' }] },
    ]);
  });

  it('a body-only template gives the body values alone, so a send without buttons is unchanged', () => {
    const t: TemplateForSend = { body_text: 'Hello {{1}}, a Diwali offer for {{2}}' };
    expect(sendParamsFor(templateVariableSlots(t), ['Asha Salon', 'Surat'])).toEqual({ body: ['Asha Salon', 'Surat'] });
    expect(sendParamsFor([], [])).toEqual({ body: [] });
    expect(buildSendComponents(t, sendParamsFor(templateVariableSlots(t), ['Asha Salon', 'Surat']))).toHaveLength(1);
  });

  it('an empty button value is still refused by the send builder, with the CRM’s wording', () => {
    const slots = templateVariableSlots(pageTemplate);
    expect(() => buildSendComponents(pageTemplate, sendParamsFor(slots, ['A', 'A', 'B', '']))).toThrow(/URL button #2 uses \{\{1\}\}/);
    expect(() => buildSendComponents(pageTemplate, sendParamsFor(slots, ['', 'A', 'B', 'C']))).toThrow(/Header/i);
  });
});
