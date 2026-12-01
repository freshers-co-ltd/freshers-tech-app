'use client';

import type {
	CleaningRequest,
	CleaningUpdate,
	CreateCleaningRequestPayload,
	RawCleaningRequestQueryResult,
	UpdateCleaningRequestPayload,
} from '@/features/cleanings/types';
import { CLEANING_STATUS } from '@/features/cleanings/types';
import { type ActionResult, mapDatabaseError } from '@/lib/serviceUtils';
import { supabase } from '@/lib/supabaseClient';

export const isRawCleaningQueryResult = (item: unknown): item is RawCleaningRequestQueryResult => {
	const i = item as RawCleaningRequestQueryResult;
	return (
		i !== null &&
		typeof i === 'object' &&
		'id' in i &&
		'cleaning_tasks' in i &&
		Array.isArray(i.cleaning_tasks)
	);
};

export const normaliseCleaningRequest = (item: RawCleaningRequestQueryResult): CleaningRequest => {
	const propertyData = Array.isArray(item.property) ? item.property[0] : item.property;
	const cleanerData = Array.isArray(item.cleaner) ? item.cleaner[0] : item.cleaner;
	const reportData = Array.isArray(item.cleaning_reports)
		? item.cleaning_reports[0]
		: item.cleaning_reports;

	return {
		...item,
		property: propertyData || null,
		tasks: item.cleaning_tasks || [],
		cleaner: cleanerData || null,
		evidence: (item.evidence || [])
			.filter((media) => media.deleted_at === null)
			.map((media) => ({
				id: media.id,
				media_url: media.media_url,
				type: media.type,
			})),
		report: reportData || null,
	};
};

export const cleaningRequestService = {
	async getCleaningRequests(
		role?: string,
		signal?: AbortSignal,
	): Promise<ActionResult<CleaningRequest[]>> {
		const {
			data: { user },
		} = await supabase.auth.getUser();

		if (!user) {
			return { data: [], error: 'Not authenticated' };
		}

		let query = supabase.from('cleanings').select(
			`
                *,
                property:properties (*),
                cleaner:profiles_public!cleanings_cleaner_id_fkey (
                    full_name, 
                    avatar_url
                ),
                evidence:evidence_media (id, media_url, type, deleted_at),
                cleaning_tasks (
                    id,
                    description,
                    is_completed,
                    is_custom
                ),
                cleaning_reports (
                    broken_items_report,
                    low_supplies_report,
                    created_at
                )
            `,
		);

		if (role === 'host') {
			query = query.eq('host_id', user.id);
		} else if (role === 'cleaner') {
			query = query.eq('cleaner_id', user.id);
		}

		if (signal) {
			query = query.abortSignal(signal);
		}

		const { data, error } = await query.order('created_at', { ascending: false });

		if (error) {
			return { data: null, error: mapDatabaseError(error) };
		}

		if (!data) {
			return { data: [], error: null };
		}

		const typedData: CleaningRequest[] = (data as unknown[])
			.filter(isRawCleaningQueryResult)
			.map(normaliseCleaningRequest);

		return { data: typedData, error: null };
	},

	async getCleaningRequestById(id: string): Promise<ActionResult<CleaningRequest>> {
		const { data, error } = await supabase
			.from('cleanings')
			.select(`
                *,
                property:properties (*),
                cleaner:profiles_public!cleanings_cleaner_id_fkey (full_name, avatar_url),
                evidence:evidence_media (id, media_url, type, deleted_at),
                cleaning_tasks (id, description, is_completed, is_custom),
                cleaning_reports (broken_items_report, low_supplies_report, created_at)
            `)
			.eq('id', id)
			.single();

		if (error) {
			return { data: null, error: mapDatabaseError(error) };
		}

		if (!isRawCleaningQueryResult(data)) {
			throw new Error('Invalid response from database for cleaning request.');
		}

		const transformed = normaliseCleaningRequest(data as RawCleaningRequestQueryResult);

		return { data: transformed, error: null };
	},

	async checkPropertyCleaningConflict(
		propertyId: string,
		date: string,
	): Promise<ActionResult<{ id: string; status: string }[]>> {
		const { data, error } = await supabase.rpc('check_property_cleaning_on_date', {
			p_property_id: propertyId,
			p_check_date: date,
		});

		if (error) {
			return { data: null, error: mapDatabaseError(error) };
		}

		return { data: data as { id: string; status: string }[], error: null };
	},

	async createCleaningRequest(
		payload: CreateCleaningRequestPayload,
	): Promise<ActionResult<CleaningRequest>> {
		const { data: id, error } = await supabase.rpc('create_cleaning_request', {
			p_property_id: payload.property_id,
			p_custom_tasks: payload.custom_tasks,
			p_information: payload.information,
			p_scheduled_start: payload.scheduled_start,
			p_stocks_included: payload.stocks_included ?? false,
		});

		if (error) {
			return { data: null, error: mapDatabaseError(error) };
		}

		return this.getCleaningRequestById(id as string);
	},

	async updateCleaningRequest(
		id: string,
		payload: CleaningUpdate,
	): Promise<ActionResult<CleaningRequest>> {
		const { error } = await supabase.from('cleanings').update(payload).eq('id', id);

		if (error) {
			return { data: null, error: mapDatabaseError(error) };
		}

		return this.getCleaningRequestById(id);
	},

	async updateCleaningRequestRPC(
		id: string,
		payload: UpdateCleaningRequestPayload,
	): Promise<ActionResult<CleaningRequest>> {
		const { error } = await supabase.rpc('update_cleaning_request', {
			p_cleaning_id: id,
			p_custom_tasks: payload.custom_tasks,
			p_information: payload.information,
			p_scheduled_start: payload.scheduled_start,
			p_stocks_included: payload.stocks_included ?? false,
		});

		if (error) {
			return { data: null, error: mapDatabaseError(error) };
		}

		return this.getCleaningRequestById(id);
	},

	async softDeleteCleaningRequest(id: string): Promise<{
		error: string | null;
		outcome: 'cancelled' | 'deleted' | null;
	}> {
		const { data: cleaning, error: fetchError } = await supabase
			.from('cleanings')
			.select('status')
			.eq('id', id)
			.single();

		if (fetchError) {
			return { error: mapDatabaseError(fetchError), outcome: null };
		}

		if (cleaning?.status === CLEANING_STATUS.REQUESTED) {
			const { error: cancelError } = await supabase.rpc('host_cancel_cleaning', {
				p_cleaning_id: id,
			});
			if (cancelError) {
				return { error: mapDatabaseError(cancelError), outcome: null };
			}
			return { error: null, outcome: 'cancelled' };
		}

		const { error } = await supabase.rpc('soft_delete_cleaning', {
			p_cleaning_id: id,
		});

		if (error) {
			return { error: mapDatabaseError(error), outcome: null };
		}

		return { error: null, outcome: 'deleted' };
	},

	async hardDeleteCleaningRequest(id: string): Promise<{
		error: string | null;
		outcome: 'deleted' | null;
	}> {
		const { error } = await supabase.from('cleanings').delete().eq('id', id);

		if (error) {
			return { error: mapDatabaseError(error), outcome: null };
		}

		return { error: null, outcome: 'deleted' };
	},
};
