import type { ReferralSpecialty, ReferralUrgency } from '../db/types.js';

export interface ExtractedField<T> {
  value: T | null;
  confidence: number | null;
}

export interface ParsedReferralLetter {
  patientName: ExtractedField<string>;
  patientDob: ExtractedField<string>;
  patientMrn: ExtractedField<string>;
  referringPractice: ExtractedField<string>;
  referringDoctor: ExtractedField<string>;
  letterDate: ExtractedField<string>;
  urgency: ExtractedField<ReferralUrgency>;
  suggestedSpecialty: ExtractedField<ReferralSpecialty>;
}

const MONTHS: Record<string, string> = {
  jan: '01',
  january: '01',
  feb: '02',
  february: '02',
  mar: '03',
  march: '03',
  apr: '04',
  april: '04',
  may: '05',
  jun: '06',
  june: '06',
  jul: '07',
  july: '07',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  dec: '12',
  december: '12',
};

function isValidIsoDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1900 || year > 2100) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function toIsoDate(year: number, month: number, day: number): string | null {
  if (!isValidIsoDate(year, month, day)) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseFlexibleDate(raw: string): string | null {
  const trimmed = raw.trim();

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoMatch) {
    return toIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }

  const dmySlashMatch = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(trimmed);
  if (dmySlashMatch) {
    return toIsoDate(
      Number(dmySlashMatch[3]),
      Number(dmySlashMatch[2]),
      Number(dmySlashMatch[1]),
    );
  }

  const dMonYMatch = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/.exec(trimmed);
  if (dMonYMatch) {
    const monthStr = MONTHS[dMonYMatch[2].toLowerCase()];
    if (!monthStr) {
      return null;
    }
    return toIsoDate(
      Number(dMonYMatch[3]),
      Number(monthStr),
      Number(dMonYMatch[1]),
    );
  }

  return null;
}

function normalizePersonName(raw: string): string {
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  const commaMatch = /^([^,]+),\s*(.+)$/.exec(trimmed);
  if (commaMatch) {
    const surnameRaw = commaMatch[1].trim();
    const givenRaw = commaMatch[2].trim();
    const surname =
      surnameRaw === surnameRaw.toUpperCase()
        ? surnameRaw.charAt(0).toUpperCase() + surnameRaw.slice(1).toLowerCase()
        : surnameRaw;
    return `${givenRaw} ${surname}`.trim();
  }
  return trimmed;
}

function matchLabeledLine(lines: string[], pattern: RegExp): string | null {
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return null;
}

function inferSpecialty(text: string): ExtractedField<ReferralSpecialty> {
  const lower = text.toLowerCase();
  const rules: Array<{ specialty: ReferralSpecialty; keywords: RegExp }> = [
    {
      specialty: 'cardiology',
      keywords: /\b(chest pain|palpitation|arrhythmia|angina|heart|cardiac|murmur|ecg|atrial fibrillation)\b/,
    },
    {
      specialty: 'dermatology',
      keywords: /\b(mole|rash|eczema|psoriasis|melanoma|lesion|skin|dermatolog)\b/,
    },
    {
      specialty: 'orthopaedics',
      keywords: /\b(shoulder|knee|hip|fracture|joint|spine|back pain|orthopaedic|stiff)\b/,
    },
    {
      specialty: 'neurology',
      keywords: /\b(weakness|slurred speech|seizure|migraine|headache|numbness|stroke|tia|tremor|neurolog)\b/,
    },
    {
      specialty: 'gastroenterology',
      keywords: /\b(abdominal|bowel|reflux|dysphagia|rectal|gastro|endoscopy|colonoscopy|liver)\b/,
    },
  ];

  for (const rule of rules) {
    if (rule.keywords.test(lower)) {
      return { value: rule.specialty, confidence: 0.85 };
    }
  }

  return { value: 'other', confidence: 0.4 };
}

export function parseReferralLetter(rawText: string): ParsedReferralLetter {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  // Patient name
  const labeledPatient = matchLabeledLine(lines, /^(?:Patient(?:\s+Name)?|Re)\s*:\s*(.+)$/i);
  const patientName: ExtractedField<string> = labeledPatient
    ? { value: normalizePersonName(labeledPatient), confidence: 0.95 }
    : { value: null, confidence: null };

  // Date of birth
  const rawDob = matchLabeledLine(
    lines,
    /^(?:Date\s+of\s+birth|D\.?O\.?B\.?|Birth\s+Date)\s*[:.]?\s*(.+)$/i,
  );
  const parsedDob = rawDob ? parseFlexibleDate(rawDob) : null;
  const patientDob: ExtractedField<string> = parsedDob
    ? { value: parsedDob, confidence: 0.95 }
    : { value: null, confidence: null };

  // MRN
  const rawMrn = matchLabeledLine(
    lines,
    /^(?:MRN|Hospital\s+no\.?|Hospital\s+Number|Medical\s+Record\s+Number)\s*[:.]?\s*(.+)$/i,
  );
  const patientMrn: ExtractedField<string> = rawMrn
    ? { value: rawMrn, confidence: 0.95 }
    : { value: null, confidence: null };

  // Referring doctor & practice
  let referringDoctor: ExtractedField<string> = { value: null, confidence: null };
  let referringPractice: ExtractedField<string> = { value: null, confidence: null };

  const fromLine = matchLabeledLine(lines, /^From\s*:\s*(.+)$/i);
  if (fromLine) {
    const parts = fromLine.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      referringDoctor = { value: parts[0], confidence: 0.95 };
      referringPractice = { value: parts.slice(1).join(', '), confidence: 0.95 };
    } else if (parts.length === 1) {
      referringDoctor = { value: parts[0], confidence: 0.85 };
    }
  } else {
    for (const line of lines.slice(0, 6)) {
      if (!referringDoctor.value && /^Dr\.?\s+[A-Z]/i.test(line)) {
        referringDoctor = { value: line, confidence: 0.85 };
      } else if (
        !referringPractice.value &&
        /\b(Practice|Medical|Group|Clinic|Surgery|Hospital|Health\s+Centre)\b/i.test(line)
      ) {
        referringPractice = { value: line, confidence: 0.85 };
      }
    }
  }

  // Letter date
  let letterDate: ExtractedField<string> = { value: null, confidence: null };
  const rawLetterDate = matchLabeledLine(lines, /^(?:Letter\s+)?Date\s*:\s*(.+)$/i);
  if (rawLetterDate) {
    const parsed = parseFlexibleDate(rawLetterDate);
    if (parsed) {
      letterDate = { value: parsed, confidence: 0.95 };
    }
  } else {
    for (const line of lines.slice(0, 6)) {
      const parsed = parseFlexibleDate(line);
      if (parsed) {
        letterDate = { value: parsed, confidence: 0.85 };
        break;
      }
    }
  }

  // Urgency
  let urgency: ExtractedField<ReferralUrgency> = { value: null, confidence: null };
  const rawUrgency = matchLabeledLine(lines, /^(?:Urgency|Priority)\s*:\s*(.+)$/i);
  if (rawUrgency) {
    const normalized = rawUrgency.toLowerCase();
    if (normalized === 'routine' || normalized === 'soon' || normalized === 'urgent') {
      urgency = { value: normalized, confidence: 0.95 };
    }
  }
  if (!urgency.value) {
    const lower = rawText.toLowerCase();
    if (/\b(urgent|urgently|emergency|immediate)\b/.test(lower)) {
      urgency = { value: 'urgent', confidence: 0.7 };
    } else if (/\bsoon\b/.test(lower)) {
      urgency = { value: 'soon', confidence: 0.65 };
    } else if (/\broutine\b/.test(lower)) {
      urgency = { value: 'routine', confidence: 0.65 };
    }
  }

  const suggestedSpecialty = inferSpecialty(rawText);

  return {
    patientName,
    patientDob,
    patientMrn,
    referringPractice,
    referringDoctor,
    letterDate,
    urgency,
    suggestedSpecialty,
  };
}
