import { getUserLimits } from '$lib/server/limits';
import { createProjectForUser, validateProjectFields } from '$lib/server/project-create';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) {
		throw redirect(302, '/login');
	}

	const { limits, usage } = await getUserLimits(locals.user.id);
	const limitReached = usage.projectsCount >= limits.maxProjects;

	return {
		limitReached,
		maxProjects: limits.maxProjects
	};
};

export const actions: Actions = {
	default: async ({ request, locals, getClientAddress }) => {
		if (!locals.user) {
			return fail(401, { error: 'Unauthorized' });
		}
		const currentUser = locals.user;

		const data = await request.formData();
		const validation = validateProjectFields({
			name: data.get('name')?.toString() || '',
			shortDescription: data.get('shortDescription')?.toString() || '',
			fullDescription: data.get('fullDescription')?.toString() || '',
			websiteUrl: data.get('websiteUrl')?.toString() || '',
			repositoryUrl: data.get('repositoryUrl')?.toString() || '',
			storeUrl: data.get('storeUrl')?.toString() || '',
			category: data.get('category')?.toString() || '',
			pricingModel: data.get('pricingModel')?.toString() || '',
			isOpenSource: data.get('isOpenSource') === 'on',
			visibility: data.get('visibility')?.toString() || ''
		});
		if (!validation.ok) {
			return fail(400, { error: validation.message });
		}

		let clientIp = '127.0.0.1';
		try {
			clientIp = getClientAddress() || '127.0.0.1';
		} catch {
			// Ignore: client address is best-effort for the audit log.
		}

		const outcome = await createProjectForUser(
			{ id: currentUser.id, username: currentUser.username, ip: clientIp },
			validation.input
		);
		if (!outcome.ok) {
			return fail(outcome.status, { error: outcome.message });
		}

		throw redirect(302, `/app/projects/${outcome.projectId}`);
	}
};
