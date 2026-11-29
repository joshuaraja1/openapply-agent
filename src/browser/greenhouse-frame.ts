/** A Greenhouse embed is usable only when the caller already verified the
 * board and requisition from the official API. This checks the live frame URL;
 * an employer page's iframe label or surrounding text is never sufficient. */
export function isExactGreenhouseEmbed(raw: string,
  expected: { boardToken: string; requisitionId: string }): boolean {
  if (!/^[a-z0-9][a-z0-9_-]{0,99}$/i.test(expected.boardToken)
    || !/^[a-z0-9_-]{1,128}$/i.test(expected.requisitionId)
    || raw.length > 4096) return false;
  try {
    const url = new URL(raw);
    return url.protocol === "https:"
      && url.hostname === "job-boards.greenhouse.io"
      && !url.port && !url.username && !url.password && !url.hash
      && url.pathname === "/embed/job_app"
      && url.searchParams.getAll("for").length === 1
      && url.searchParams.getAll("token").length === 1
      && url.searchParams.get("for")?.toLowerCase() === expected.boardToken.toLowerCase()
      && url.searchParams.get("token")?.toLowerCase() === expected.requisitionId.toLowerCase();
  } catch { return false; }
}
