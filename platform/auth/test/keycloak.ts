// Keycloak's admin API for one test realm (bootstrap admin, local fixture
// credentials), used by the service tests and by the end-to-end suite.

/** Every fixture user's password at the IdP. */
export const PASSWORD = "fixture-password";

export const unique = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 8)}`;

export function keycloakAdmin(origin: string, realm: string) {
  let token: { value: string; until: number } | null = null;

  async function admin(path: string, method = "GET", body?: unknown) {
    if (!token || Date.now() > token.until) {
      const res = await fetch(`${origin}/realms/master/protocol/openid-connect/token`, {
        method: "POST",
        body: new URLSearchParams({ client_id: "admin-cli", username: "local-admin", password: "local-admin-password", grant_type: "password" }),
      });
      const granted = (await res.json()) as { access_token: string; expires_in: number };
      token = { value: granted.access_token, until: Date.now() + (granted.expires_in - 10) * 1000 };
    }
    const res = await fetch(`${origin}/admin/realms/${realm}${path}`, {
      method,
      headers: { authorization: `Bearer ${token.value}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`keycloak ${method} ${realm}${path}: ${res.status} ${await res.text()}`);
    return res;
  }

  return {
    /** Creates a user and returns its id, the IdP `sub`. */
    async createUser(username: string, email: string, emailVerified = true): Promise<string> {
      const res = await admin("/users", "POST", {
        username, email, emailVerified, enabled: true, firstName: username, lastName: "Fixture",
        credentials: [{ type: "password", value: PASSWORD, temporary: false }],
      });
      return res.headers.get("location")!.split("/").pop()!;
    },
    async updateUser(id: string, changes: Record<string, unknown>) {
      await admin(`/users/${id}`, "PUT", changes);
    },
    async createClient(client: Record<string, unknown>) {
      await admin("/clients", "POST", client);
    },
    /** Deletes the client with this clientId, if there is one. */
    async deleteClient(clientId: string) {
      const found = (await (await admin(`/clients?${new URLSearchParams({ clientId })}`)).json()) as { id: string }[];
      for (const { id } of found) await admin(`/clients/${id}`, "DELETE");
    },
    async deleteUser(id: string) {
      await admin(`/users/${id}`, "DELETE");
    },
  };
}
