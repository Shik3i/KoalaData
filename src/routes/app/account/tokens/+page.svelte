<script lang="ts">
	import Icon from '$lib/components/Icon.svelte';
	import { enhance } from '$app/forms';

	let { data, form } = $props();

	let creating = $state(false);
	let revokingId = $state<string | null>(null);

	const statusLabels: Record<string, string> = {
		active: 'Active',
		expired: 'Expired',
		revoked: 'Revoked'
	};

	function formatDate(timestamp: number | null) {
		if (timestamp === null) return 'Never';
		return new Date(timestamp * 1000).toLocaleString();
	}
</script>

<svelte:head>
	<title>API Keys - KoalaData</title>
</svelte:head>

<div class="container tokens-page">
	<div class="account-grid">
		<!-- Sidebar Navigation -->
		<aside class="card sidebar-nav">
			<h3>Settings</h3>
			<ul class="nav-list">
				<li><a href="/app/account"><Icon name="user-circle" /> Profile Settings</a></li>
				<li><a href="/app/account/security"><Icon name="lock-key" /> Security & Sessions</a></li>
				<li><a href="/app/account/tokens" class="active" aria-current="page"><Icon name="key" /> API Keys</a></li>
			</ul>
		</aside>

		<!-- Main Settings Area -->
		<div class="settings-content">
			<section class="card settings-card">
				<h2>API Keys</h2>
				<p class="text-muted">
					Personal API keys let you or an AI agent read your projects, metrics, and import history and
					upload CSV imports through the JSON API under <code>/api/v1</code>. A key acts with your full
					account permissions, so treat it like a password.
				</p>
			</section>

			{#if form?.token}
				<section class="card settings-card token-reveal" aria-labelledby="new-key-title">
					<h2 id="new-key-title">Your new API key</h2>
					<div class="alert alert-warning" role="status">
						<p><strong>Copy this key now. It will not be shown again.</strong></p>
						<code class="token-value">{form.token}</code>
						<p class="token-hint">
							Send it as <code>Authorization: Bearer &lt;key&gt;</code> to <code>/api/v1</code>.
						</p>
					</div>
				</section>
			{/if}

			<section class="card settings-card form-section">
				<h2>Create API Key</h2>
				<p class="text-muted">
					You can keep up to {data.maxActiveKeys} active keys. Give each key a name that tells you where it is used.
				</p>

				{#if form?.error}
					<div class="alert alert-danger" role="alert">
						{form.error}
					</div>
				{/if}

				<form
					action="?/createToken"
					method="POST"
					use:enhance={() => {
						creating = true;
						return async ({ update }) => {
							try {
								await update({ reset: true });
							} finally {
								creating = false;
							}
						};
					}}
				>
					<div class="form-group">
						<label for="tokenName">Key name</label>
						<input
							type="text"
							id="tokenName"
							name="name"
							maxlength="100"
							placeholder="e.g. Hermes agent"
							autocomplete="off"
							required
							disabled={creating}
						/>
					</div>

					<div class="form-group">
						<label for="tokenExpiry">Expires</label>
						<select id="tokenExpiry" name="expires_in" disabled={creating}>
							<option value="30">In 30 days</option>
							<option value="90">In 90 days</option>
							<option value="365" selected>In 365 days</option>
							<option value="never">Never</option>
						</select>
					</div>

					<button type="submit" class="btn btn-primary" disabled={creating}>
						{creating ? 'Creating...' : 'Create API Key'}
					</button>
				</form>
			</section>

			<section class="card settings-card token-section">
				<h2>Existing API Keys</h2>
				<p class="text-muted">Revoking a key takes effect immediately. Existing keys can be revoked at any time.</p>

				{#if form?.success && !form?.token}
					<div class="alert alert-success" role="status">
						{form.success}
					</div>
				{/if}

				{#if data.tokens.length === 0}
					<p class="empty-state text-muted">You have not created any API keys yet.</p>
				{:else}
					<div class="table-wrapper">
						<table>
							<thead>
								<tr>
									<th scope="col">Name</th>
									<th scope="col">Prefix</th>
									<th scope="col">Created</th>
									<th scope="col">Expires</th>
									<th scope="col">Last used</th>
									<th scope="col">Status</th>
									<th scope="col"><span class="sr-only">Actions</span></th>
								</tr>
							</thead>
							<tbody>
								{#each data.tokens as token (token.id)}
									<tr>
										<td>{token.name}</td>
										<td><code>{token.prefix}…</code></td>
										<td>{formatDate(token.createdAt)}</td>
										<td>{formatDate(token.expiresAt)}</td>
										<td>{token.lastUsedAt ? formatDate(token.lastUsedAt) : 'Never used'}</td>
										<td>
											<span class="status-badge status-{token.status}">{statusLabels[token.status]}</span>
										</td>
										<td class="action-cell">
											{#if token.status !== 'revoked'}
												<form
													action="?/revokeToken"
													method="POST"
													use:enhance={() => {
														revokingId = token.id;
														return async ({ update }) => {
															try {
																await update();
															} finally {
																revokingId = null;
															}
														};
													}}
												>
													<input type="hidden" name="tokenId" value={token.id} />
													<button
														type="submit"
														class="btn btn-danger btn-sm"
														disabled={revokingId === token.id}
													>
														{revokingId === token.id ? 'Revoking...' : 'Revoke'}
													</button>
												</form>
											{/if}
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				{/if}
			</section>
		</div>
	</div>
</div>

<style>
	.tokens-page {
		padding-block: 2rem;
	}

	.account-grid {
		display: grid;
		grid-template-columns: 250px 1fr;
		gap: 2rem;
	}

	@media (max-width: 768px) {
		.account-grid {
			grid-template-columns: 1fr;
		}
	}

	.sidebar-nav h3 {
		margin-bottom: 1rem;
		font-size: 1.1rem;
	}

	.nav-list {
		list-style: none;
	}

	.nav-list li {
		margin-bottom: 0.5rem;
	}

	.nav-list a {
		display: block;
		padding: 0.5rem 0.75rem;
		border-radius: var(--radius-md);
		color: var(--text-base);
		font-weight: 500;
	}

	.nav-list a:hover,
	.nav-list a.active {
		background-color: var(--primary-bg);
		color: var(--primary);
		text-decoration: none;
	}

	.settings-content {
		display: flex;
		flex-direction: column;
		gap: 2rem;
		min-width: 0;
	}

	.settings-card h2 {
		margin-bottom: 0.25rem;
	}

	.form-group {
		margin-bottom: 1.5rem;
	}

	.token-value {
		display: block;
		margin: 0.75rem 0;
		padding: 0.75rem;
		border: 1px dashed currentColor;
		border-radius: var(--radius-md);
		font-size: 1rem;
		word-break: break-all;
		user-select: all;
		background-color: var(--bg-inset);
	}

	.token-hint {
		margin-top: 0.5rem;
		font-weight: 400;
	}

	.token-section .table-wrapper {
		margin-top: 1rem;
	}

	.empty-state {
		margin-top: 1rem;
	}

	.action-cell {
		text-align: right;
	}

	.status-badge {
		display: inline-block;
		padding: 0.1rem 0.5rem;
		border-radius: var(--radius-sm);
		font-size: 0.75rem;
		font-weight: 600;
	}

	.status-active {
		background-color: var(--success-bg);
		color: var(--success);
	}

	.status-expired {
		background-color: var(--warning-bg);
		color: var(--warning);
	}

	.status-revoked {
		background-color: var(--bg-inset);
		color: var(--text-muted);
	}

	@media (max-width: 640px) {
		.tokens-page {
			padding-block: 0.5rem 1.5rem;
		}
	}
</style>
