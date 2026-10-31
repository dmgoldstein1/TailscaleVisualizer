# you asked

message time: 2026-10-30 18:07:58

How can I programatically create specifically scoped Tailscale OAuth credentials?

---

# chatgpt response

I’ll check Tailscale’s current API and documentation to distinguish creating OAuth credentials from using them, and whether the API supports assigning scopes and tags at creation time.

**Yes. As of October 2026, Tailscale supports programmatically creating OAuth clients with specifically defined permission scopes and device tags.** You can do this using Tailscale's REST API or its official Terraform provider, which also works with OpenTofu.

The particularly useful feature for your credential-broker architecture is that you can create separate OAuth credentials for different agents, granting each only the permissions it needs.

## 1. Using OpenTofu or Terraform

Tailscale provides an official resource called [`tailscale_oauth_client`](https://registry.terraform.io/providers/tailscale/tailscale/latest/docs/resources/oauth_client).

For example, suppose you want to create an OAuth client that can read your tailnet's DNS configuration but cannot modify it.

<Code sensitive = true
}
</CodeBlock>

The resource creates an OAuth client with the specified permissions and exposes its client ID and secret.

You can initialize and au init
tofu plan
tofu apply
```

The Tailscale provider accepts authentication through the follport TAILSCALE_TAILNET="-"
```

The initial credential must have sufficient permissions to create the requested child credential. An unrestricted API key belonging to an appropriately privileged administrator is another bootstrap option.

**Important:** The generated secret is sensitive, but marking it sensitive in OpenTofu does not keep it out of state. The state must be encrypted, access-controlled, and protected from untrusted agents.

Sources: <Cite refs={["turn891972search0","turn891972search7"]}/>

## 2. Using the REST API directly

You don't need Terraform or OpenTofu. Tailscale's Go API client confirms that OAuth clients are created through the standard keys endpoint:

<text weight="medium">POST `https://api.tailscale.com/api/v2/tailnet/-/keys`</text>

The essential difference from creating a device authenticatjson

# Display non-secret metadata only.
jq '{id, keyType, scopes, tags}' oauth-client.json
</CodeBlock>

The API returns an object containing, among other properties:

| Field | Meaning |
|---|---|
| `id` | OAuth client ID |
| `key` | OAuth client secret |
| `keyType` | `client` |
| `scopes` | Granted API permission scopes |
| `tags` | Authorized device tags |
| `description` | Credential description |

The client secret is returned when created and cannot subsequently be retrieved. The example saves it in a local file with restrictive permissions. In production, capture it directly into your secrets manager and avoid writing it into logs.

This REST request format is confirmed by Tailscale's own Go client implementation and tests. <Cite refs={["turn896036search0","turn896036search3"]}/> also programmatically upt",
  "description": "DNS Reader Agent",
  "scopes": ["dns:read", "devices:core:read"],
  "tags": []
}
```

This replaces the client's permissions configuration; it is not a partial patch. <Cite refs={["turn896036view0","turn896036search0"]}/>

## 3. What can you scope?

Some examples from Tailscale's current permission model:

| Scope | Granted capabilities |
|---|---|
| `dns:read` | Read DNS configuration |
| `dns` | Read and modify DNS configuration |
| `devices:core:read` | Read device information |
| `devices:core` | Manage device lifecycle and tags |
| `devices:routes:read` | Read subnet/exit-node routes |
| `auth_keys` | Create and manage device authentication keys |
| `policy_file:read` | Read and validate access policies, with required companion scopes |
| `oauth_keys` | Manage OAuth credentials; documented operations include reading and deleting |
| `all:read` | Broad read-only access |
| `all` | Full administrative API access |

The authoritative scope-to-endpoint mapping is in Tailscale's <Link url="https://tailscale.com/docs/reference/trust-credentials#scopes" title="Trust credentials scope reference"/>. <Cite refs={["turn544252view3","turn765947search0"]}/>

For scopes such as `auth_keys` and `devices:core`, you must also supply permitted device tags. Those tags restrict which identities the credential can assign to devices; they do not generally restrict which existing devices an API endpoint can read or manage.

## 4. Important security consideration: credential delegation

For a credential broker, the most important distinction is **permission to use a scoped credential versus permission to create another credential**.

Tailscale's published `oauth_keys` scope describes management operations, but its endpoint table does not explicitly list OAuth-client creation. Accordingly, I would not assume an `oauth_keys` credential alone can mint new clients.

The reliable bootstrap approach is an administrator-issued API token, or an appropriately privileged `all` credential kept outside the agent environment. <Cite refs={["turn544252view3","turn891972search1"]}/>

For your multi-VM software factory, I would separate the architecture like this:

<box border radius="xl" padding={3} gap={2}>
  <box align="center" gap={1}>
    <box background="surface-secondary" radius="lg" padding={3} width="85%" align="center" gap={1}>
      <icon name="shield-check" size="lg"/>
      **Tailscale credential issuer**
      <caption>Privileged bootstrap credential</caption>
    </box>
    <icon name="arrow-down" color="secondary"/>
    <box background="surface-secondary" radius="lg" padding={3} width="85%" align="center" gap={1}>
      <icon name="lock-keyhole" size="lg"/>
      **Credential broker**
      <caption>Validates requests against an allowlisted scope policy</caption>
    </box>
  </box>
  <svg viewBox="0 0 330 39" width="100%" xmlns="http://www.w3.org/2000/svg">
    <path d="M165 0 V15 M55 15 H275 M55 15 V31 M165 15 V31 M275 15 V31" stroke="currentColor" strokeWidth="1.5" opacity=".5" fill="none"/>
    {#each [55,165,275] as x}
      <path d={`M${x-4} 26 L${x} 32 L${x+4} 26`} fill="none" stroke="currentColor" strokeWidth="1.5"/>
    {/each}
  </svg>
  <grid columns={3} gap={2}>
    {#each [{name:"Agent A",scope:"dns:read"},{name:"Agent B",scope:"devices:core:read"},{name:"Agent C",scope:"auth_keys + tags"}] as agent}
      <grid-item>
        <box border radius="md" padding={2} align="center" gap={1}>
          <icon name="server" color="secondary"/>
          <text weight="medium" size="sm">{agent.name}</text>
          <text size="2xs" color="secondary" textAlign="center">{agent.scope}</text>
        </box>
      </grid-item>
    {/each}
  </grid>
</box>

The broker should check the requested scopes and tags against a per-agent policy before creating credentials. Crucially, agents should never be able to supply arbitrary scope arrays to a privileged issuer without that independent authorization check.

Also, an OAuth client secret is long-lived even though the access tokens it produces expire after approximately one hour. For short tasks, a broker can retain the client secret and issue narrowly scoped, short-lived access tokens instead. Tailscale also supports federated OIDC workload identities, which can avoid long-lived client secrets when your infrastructure can provide suitable identity assertions. <Cite refs={["turn749379search2","turn749379search0"]}/>

**My recommendation for your architecture:** Use direct REST calls for credential issuance and revocation, with the privileged issuer isolated from agents. Use OpenTofu for stable, declaratively managed service credentials rather than rapidly created per-task credentials. This avoids accumulating sensitive per-task secrets in OpenTofu state while retaining precise, programmatic control over permissions.