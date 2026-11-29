import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { PDFDocument, StandardFonts } from "pdf-lib";

export interface FictionalFact {
  id: string;
  statement: string;
  source: string;
  verified: boolean;
}

export interface FictionalProfile {
  name: string;
  email: string;
  facts: FictionalFact[];
}

export const fictionalProfile: FictionalProfile = {
  name: "Avery Example",
  email: "avery@example.invalid",
  facts: [
    { id: "course-project", statement: "Built a coursework project that organizes invented job listings.",
      source: "fictional coursework record", verified: true },
    { id: "web-form", statement: "Created a sample web form for a classroom exercise.",
      source: "fictional classroom project", verified: true },
  ],
};

/** Deterministic fixture renderer. It never rewrites or invents profile claims. */
export async function renderFictionalResume(profile: FictionalProfile, jobId: string,
  factIds: string[], outputPath: string): Promise<{ sha256: string; factIds: string[] }> {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(jobId) || !profile.name || !/^\S+@\S+\.\S+$/.test(profile.email)
    || factIds.length < 1 || factIds.length > 8 || new Set(factIds).size !== factIds.length) {
    throw new Error("Invalid fictional resume inputs");
  }
  const facts = factIds.map(id => profile.facts.find(fact => fact.id === id));
  if (facts.some(fact => !fact || !fact.verified || !fact.source.trim() || !fact.statement.trim())) {
    throw new Error("Unsupported or unverified accomplishment");
  }
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText(profile.name, { x: 48, y: 730, font, size: 20 });
  page.drawText(profile.email, { x: 48, y: 707, font, size: 10 });
  page.drawText(`Fixture job: ${jobId}`, { x: 48, y: 678, font, size: 12 });
  page.drawText("Verified fictional accomplishments", { x: 48, y: 648, font, size: 13 });
  facts.forEach((fact, index) => {
    page.drawText(`- ${fact!.statement}`, { x: 48, y: 620 - index * 25, font, size: 10 });
  });
  page.drawText("Simulation only - no real employer or applicant", { x: 48, y: 42, font, size: 9 });
  const bytes = Buffer.from(await pdf.save());
  await writeFile(outputPath, bytes, { mode: 0o600 });
  return { sha256: createHash("sha256").update(bytes).digest("hex"), factIds: [...factIds] };
}
