import type { CandidateVault } from "../cloud/candidate-vault.js";
import type { DynamoHostedSiteSessionRegistry } from "../cloud/aws-hosted-site-session-registry.js";
import type { DynamoSiteConnectIntents } from "../cloud/aws-site-connect-intent.js";
import { canonicalSiteHost } from "../cloud/hosted-site-session.js";
import { disconnectHostedSiteSession, type SiteSessionTaskStopPort }
  from "../cloud/hosted-site-session-lifecycle.js";
import type { SiteConnectionHttpPorts } from "./site-connections-http.js";

export interface SupportedSite { name: string; host: string }

/** Account-side composition; a browser task cannot read the registry, vault,
 * or handoff intent. The service is not exported from a deployed Lambda yet. */
export class AwsSiteConnectionPorts implements SiteConnectionHttpPorts {
  private readonly supported: readonly SupportedSite[];
  constructor(sites: readonly SupportedSite[], private readonly registry:
    Pick<DynamoHostedSiteSessionRegistry, "read" | "revoke" | "confirmPurged">,
  private readonly intents: Pick<DynamoSiteConnectIntents, "begin" | "read" | "consent">,
  private readonly vault: Pick<CandidateVault, "deleteSiteSession">,
  private readonly tasks: SiteSessionTaskStopPort,
  private readonly nowEpoch: () => number = () => Math.floor(Date.now() / 1000)) {
    if (sites.length < 1 || sites.length > 20) throw new Error("Supported site set is invalid");
    const hosts = new Set<string>();
    this.supported = sites.map(site => {
      if (!site.name.trim() || site.name.length > 80) throw new Error("Supported site name is invalid");
      const host = canonicalSiteHost(site.host);
      if (hosts.has(host)) throw new Error("Duplicate supported site");
      hosts.add(host);
      return Object.freeze({ name: site.name.trim(), host });
    });
  }

  private exactSite(host: string): string {
    const canonical = canonicalSiteHost(host);
    if (!this.supported.some(site => site.host === canonical)) throw new Error("Unsupported site");
    return canonical;
  }

  async list(candidateId: string) {
    const connections = [];
    for (const site of this.supported) {
      const row = await this.registry.read(candidateId, site.host);
      if (!row || (row.state === "revoked" && row.purgeComplete)) continue;
      connections.push({ host: site.host, status: row.state === "active"
        ? (row.expiresAtEpoch <= this.nowEpoch() ? "expired" : "active") : "revoking",
        expiresAt: new Date(row.expiresAtEpoch * 1000).toISOString() });
    }
    return { supportedSites: [...this.supported], connections };
  }

  async beginConnect(candidateId: string, siteHost: string): Promise<{ handoffPath: string }> {
    const host = this.exactSite(siteHost);
    const prior = await this.registry.read(candidateId, host);
    if (prior?.state === "active" || (prior?.state === "revoked" && !prior.purgeComplete)) {
      throw new Error("A site session is already active or being revoked");
    }
    const handoffId = await this.intents.begin(candidateId, host, this.nowEpoch());
    return { handoffPath: `/site-connect/${handoffId}` };
  }

  async consentToSave(candidateId: string, handoffId: string,
    siteHost: string): Promise<"consented"> {
    const host = this.exactSite(siteHost);
    const intent = await this.intents.read(candidateId, handoffId);
    if (!intent || intent.siteHost !== host || intent.state !== "pending"
      || intent.expiresAtEpoch <= this.nowEpoch()) throw new Error("Site handoff unavailable");
    const prior = await this.registry.read(candidateId, host);
    if (prior?.state === "active" || (prior?.state === "revoked" && !prior.purgeComplete)) {
      throw new Error("Site session is unavailable");
    }
    await this.intents.consent(candidateId, handoffId, host, this.nowEpoch());
    return "consented";
  }

  async disconnect(candidateId: string, siteHost: string): Promise<"revoked" | "absent"> {
    const host = this.exactSite(siteHost);
    const row = await this.registry.read(candidateId, host);
    if (!row) return "absent";
    return disconnectHostedSiteSession({ candidateId, siteHost: host,
      artifactId: row.artifactId, revision: row.revision }, {
      registry: this.registry, vault: this.vault, tasks: this.tasks }, this.nowEpoch());
  }
}
