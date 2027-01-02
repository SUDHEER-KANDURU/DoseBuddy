const SERIOUS_REPORTS = [
  /\b(chest pain|chest pressure|difficulty breathing|can't breathe|cannot breathe|trouble breathing)\b/gi,
  /\b(severe headache|worst headache|sudden headache|facial drooping|face drooping|slurred speech|speech slurred|can't speak)\b/gi,
  /\b(weakness|numbness|paralysis)\b.{0,35}\b(one side|left side|right side)\b/gi,
  /\b(severe allergic reaction|anaphylaxis|throat swelling|overdose|took too much|double dose)\b/gi,
  /\b(high fever)\b.{0,35}\b(stiff neck|confusion|rash)\b/gi,
  /\b(severe bleeding|bleeding heavily|blood won't stop|blood will not stop|unconscious|unresponsive|passed out|loss of consciousness)\b/gi,
  /\b(stroke|collapsed|medical emergency|urgent medical assistance|need an ambulance)\b/gi
];

export function detectEmergencyRisk(message: string): { level: "POSSIBLE_EMERGENCY"; source: "RULES" } | null {
  const text = String(message || "").slice(0, 2000);
  if (/^\s*(what (are|is|if)|why |when |how (do|can|to)|can |could |is it |tell me about|explain |symptoms of|signs of)\b/i.test(text)) return null;
  if (/\b(for (an? )?(essay|article|school|class|research)|hypothetically|in a hypothetical|as an example|last year|years ago)\b/i.test(text)) return null;
  for (const pattern of SERIOUS_REPORTS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const before = text.slice(Math.max(0, match.index - 55), match.index).toLowerCase();
      if (/\b(no|not|without|never|don't|do not|doesn't|does not|denies|isn't|is not)\s+(?:(?:have|having|experiencing|any|signs of)\s+)*$/.test(before)) continue;
      if (/\b(quote|quoted|example|hypothetical|imagine|suppose)\b.{0,30}$/.test(before)) continue;
      if (/\b(a patient|patients|someone might|people with)\b.{0,30}$/.test(before)) continue;
      if (!/\b(i|i'm|i am|my|me|we|we're|we are|our|someone|somebody|he|she|they|mother|father|friend|wife|husband|child|need|help)\b/i.test(text)) continue;
      return { level: "POSSIBLE_EMERGENCY", source: "RULES" };
    }
  }
  return null;
}
