export interface AuditOwner {
  user_id: string
  username: string | null
  display_name: string | null
  org_code: string | null
  org_name: string | null
  captured_at: number | null
  source: "creation_snapshot" | "current_profile" | "missing"
  supplemented_fields: string[]
}
export interface AuditFacets {
  organizations: { value: string; label: string; count: number }[]
  users: { value: string; label: string; count: number }[]
  scope: "exact_organization"
}
