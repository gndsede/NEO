/** Prefixo do cache do painel — invalidado quando um documento muda de status. */
export function complianceCachePrefix(companyId: string) {
  return `reports:compliance-overview:${companyId}:`;
}
