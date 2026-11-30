export interface AgentIdentityRow {
  id: number;
  name: string;
  needs_review?: boolean | number | null;
}

function normaliseAgentName(raw: unknown): string {
  return String(raw ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Maps auto-created handset identities (for example "Carol" or "Mary") to
 * the one configured team identity they can represent. Explicit aliases are
 * honoured first. A fuzzy name is accepted only for a needs-review identity
 * and only when the match is unique, so legitimate agents are not merged.
 */
export function canonicalAgentIdMap(
  teamAgents: AgentIdentityRow[],
  allAgents: AgentIdentityRow[],
  aliases: Array<{ alias_normalised: string; agent_id: number }> = []
): Map<number, number> {
  const result = new Map<number, number>();
  const teamById = new Map(teamAgents.map((agent) => [Number(agent.id), agent]));
  const teamNames = teamAgents.map((agent) => ({
    id: Number(agent.id),
    name: normaliseAgentName(agent.name),
  }));

  for (const agent of teamAgents) result.set(Number(agent.id), Number(agent.id));

  for (const alias of aliases) {
    const canonical = Number(alias.agent_id);
    if (!teamById.has(canonical)) continue;
    const aliasName = normaliseAgentName(alias.alias_normalised);
    for (const source of allAgents) {
      if (normaliseAgentName(source.name) === aliasName) result.set(Number(source.id), canonical);
    }
  }

  for (const source of allAgents) {
    const sourceId = Number(source.id);
    if (result.has(sourceId)) continue;
    const needsReview = source.needs_review === true || Number(source.needs_review) === 1;
    if (!needsReview) continue;
    const sourceName = normaliseAgentName(source.name);
    if (!sourceName || ["agent", "unknown", "unknown agent"].includes(sourceName)) continue;
    const matches = teamNames.filter(({ name }) =>
      name === sourceName || name.startsWith(`${sourceName} `) || sourceName.startsWith(`${name} `)
    );
    if (matches.length === 1) result.set(sourceId, matches[0].id);
  }

  return result;
}
