CREATE EXTENSION IF NOT EXISTS supabase_vault;

CREATE EXTENSION IF NOT EXISTS pg_cron;

CREATE EXTENSION IF NOT EXISTS pg_net;

CREATE
OR REPLACE FUNCTION public.delete_expired_evidence () RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
    search_path = public AS $$
DECLARE
    rec RECORD;
    v_supabase_url TEXT;
    v_service_key TEXT;
    v_headers JSONB;
    v_object_url TEXT;
BEGIN
    SELECT decrypted_secret INTO v_supabase_url
    FROM vault.decrypted_secrets
    WHERE name = 'supabase_url'
    ORDER BY created_at DESC
    LIMIT 1;

    SELECT decrypted_secret INTO v_service_key
    FROM vault.decrypted_secrets
    WHERE name = 'service_role_key'
    ORDER BY created_at DESC
    LIMIT 1;

    v_supabase_url := trim(v_supabase_url);
    v_service_key := trim(v_service_key);

    IF v_supabase_url IS NULL OR v_supabase_url = '' OR v_service_key IS NULL OR v_service_key = '' THEN
        RAISE EXCEPTION 'supabase_url or service_role_key not configured in vault';
    END IF;

    v_supabase_url := rtrim(v_supabase_url, '/');
    v_headers := jsonb_build_object('apikey', v_service_key);

    IF v_service_key LIKE 'eyJ%' THEN
        v_headers := v_headers || jsonb_build_object('Authorization', 'Bearer ' || v_service_key);
    END IF;

    FOR rec IN
        SELECT em.id, em.media_url
        FROM public.evidence_media em
        JOIN public.cleanings c ON em.cleaning_id = c.id
        WHERE c.status = 'completed'
          AND c.clock_out_time IS NOT NULL
          AND c.clock_out_time < NOW() - INTERVAL '20 days'
          AND em.deleted_at IS NULL
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM storage.objects so
            WHERE so.bucket_id = 'cleaning-media'
              AND so.name = rec.media_url
        ) THEN
            UPDATE public.evidence_media
            SET deleted_at = NOW()
            WHERE id = rec.id;
            CONTINUE;
        END IF;

        v_object_url := v_supabase_url || '/storage/v1/object/cleaning-media/' || rec.media_url;

        IF EXISTS (
            SELECT 1
            FROM net.http_request_queue q
            WHERE q.url = v_object_url
        ) THEN
            CONTINUE;
        END IF;

        PERFORM net.http_delete (
            url := v_object_url,
            headers := v_headers
        );
    END LOOP;
END;
$$;

REVOKE
EXECUTE ON FUNCTION public.delete_expired_evidence ()
FROM
    PUBLIC,
    anon,
    authenticated;

GRANT
EXECUTE ON FUNCTION public.delete_expired_evidence () TO service_role;

CREATE
OR REPLACE FUNCTION public.cleanup_unconfirmed_users (days_threshold int DEFAULT 7) RETURNS int LANGUAGE plpgsql SECURITY DEFINER
SET
    search_path = public AS $$
DECLARE
    deleted_count int := 0;
    skipped_count int := 0;
    ghost_record record;
BEGIN
    FOR ghost_record IN
        SELECT au.id
        FROM auth.users au
        WHERE (au.email_confirmed_at IS NULL
   OR (au.email_confirmed_at IS NOT NULL
       AND (au.raw_user_meta_data->>'password_set' IS NULL
            OR au.raw_user_meta_data->>'password_set' = 'false')))
          AND au.created_at < now() - (days_threshold || ' days')::interval
    LOOP
        BEGIN
            IF EXISTS (SELECT 1 FROM public.properties WHERE host_id = ghost_record.id)
                OR EXISTS (SELECT 1 FROM public.properties WHERE main_cleaner_id = ghost_record.id)
                OR EXISTS (SELECT 1 FROM public.cleanings WHERE host_id = ghost_record.id OR cleaner_id = ghost_record.id)
                OR EXISTS (SELECT 1 FROM public.cleaning_reports WHERE cleaner_id = ghost_record.id)
                OR EXISTS (SELECT 1 FROM public.evidence_media WHERE uploader_id = ghost_record.id)
                OR EXISTS (SELECT 1 FROM public.ical_feeds WHERE owner_id = ghost_record.id)
                OR EXISTS (SELECT 1 FROM public.notifications WHERE user_id = ghost_record.id)
                OR EXISTS (SELECT 1 FROM public.notification_preferences WHERE user_id = ghost_record.id)
                OR EXISTS (SELECT 1 FROM public.push_subscriptions WHERE user_id = ghost_record.id)
                OR EXISTS (SELECT 1 FROM public.subscriptions WHERE host_id = ghost_record.id)
                OR EXISTS (SELECT 1 FROM public.audit_logs WHERE actor_id = ghost_record.id OR target_id = ghost_record.id::TEXT)
            THEN
                skipped_count := skipped_count + 1;
                CONTINUE;
            END IF;

            DELETE FROM public.profiles WHERE id = ghost_record.id;
            DELETE FROM auth.users WHERE id = ghost_record.id;
            deleted_count := deleted_count + 1;
        EXCEPTION WHEN OTHERS THEN
            RAISE NOTICE 'Failed to cleanup unconfirmed user %: %', ghost_record.id, SQLERRM;
            skipped_count := skipped_count + 1;
            CONTINUE;
        END;
    END LOOP;

    RAISE NOTICE 'cleanup_unconfirmed_users: deleted %, skipped %', deleted_count, skipped_count;
    RETURN deleted_count;
END;
$$;

REVOKE
EXECUTE ON FUNCTION public.cleanup_unconfirmed_users (integer)
FROM
    PUBLIC,
    anon,
    authenticated;

GRANT
EXECUTE ON FUNCTION public.cleanup_unconfirmed_users (integer) TO service_role;

SELECT
    cron.schedule ('reconcile-expired-evidence', '15 3 * * *', 'SELECT public.delete_expired_evidence()');
