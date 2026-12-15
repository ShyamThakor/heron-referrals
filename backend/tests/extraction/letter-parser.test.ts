import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseFlexibleDate,
  parseReferralLetter,
} from '../../src/extraction/letter-parser.js';

describe('parseFlexibleDate', () => {
  it('parses ISO, day-first slash, and named-month dates', () => {
    assert.equal(parseFlexibleDate('1971-09-05'), '1971-09-05');
    assert.equal(parseFlexibleDate('22/01/1987'), '1987-01-22');
    assert.equal(parseFlexibleDate('14 Jul 1955'), '1955-07-14');
    assert.equal(parseFlexibleDate('31/02/2020'), null);
  });
});

describe('parseReferralLetter', () => {
  it('extracts standard referral letter fields and orthopaedics specialty', () => {
    const text = `REFERRAL LETTER
From: Dr Lena Marsh, Harbourside Practice
Date: 2026-11-22
Patient: Felix Ombersley
Date of birth: 1971-09-05
MRN: HR-620044
Urgency: Routine
Reason for referral:
Painful, stiff right shoulder for four months, not improving with exercises.`;

    const parsed = parseReferralLetter(text);
    assert.equal(parsed.referringDoctor.value, 'Dr Lena Marsh');
    assert.equal(parsed.referringPractice.value, 'Harbourside Practice');
    assert.equal(parsed.letterDate.value, '2026-11-22');
    assert.equal(parsed.patientName.value, 'Felix Ombersley');
    assert.equal(parsed.patientDob.value, '1971-09-05');
    assert.equal(parsed.patientMrn.value, 'HR-620044');
    assert.equal(parsed.urgency.value, 'routine');
    assert.equal(parsed.suggestedSpecialty.value, 'orthopaedics');
    assert.ok((parsed.patientName.confidence ?? 0) >= 0.9);
  });

  it('handles surname-first names, DOB, Hospital no., Priority, and dermatology', () => {
    const text = `Kingfisher Medical Group
Dr Owen Tallis
26 Nov 2026
Re: DRAYCOTT, Imogen
DOB: 22/01/1987
Hospital no. HR-731590
Priority: Soon
I would be grateful if you could see this lady with a changing mole on her back.`;

    const parsed = parseReferralLetter(text);
    assert.equal(parsed.referringPractice.value, 'Kingfisher Medical Group');
    assert.equal(parsed.referringDoctor.value, 'Dr Owen Tallis');
    assert.equal(parsed.letterDate.value, '2026-11-26');
    assert.equal(parsed.patientName.value, 'Imogen Draycott');
    assert.equal(parsed.patientDob.value, '1987-01-22');
    assert.equal(parsed.patientMrn.value, 'HR-731590');
    assert.equal(parsed.urgency.value, 'soon');
    assert.equal(parsed.suggestedSpecialty.value, 'dermatology');
  });

  it('falls back to urgency in text and handles missing fields gracefully', () => {
    const text = `Please see this patient urgently for chest pain on exertion.`;
    const parsed = parseReferralLetter(text);

    assert.equal(parsed.patientName.value, null);
    assert.equal(parsed.patientDob.value, null);
    assert.equal(parsed.patientMrn.value, null);
    assert.equal(parsed.urgency.value, 'urgent');
    assert.equal(parsed.urgency.confidence, 0.7);
    assert.equal(parsed.suggestedSpecialty.value, 'cardiology');
  });
});
