import { useCallback, useRef, useState } from 'react';
import { toast } from '@/components/Toast';
import { DICT } from '@/dictionary';
import { convertVideoForPlayback, isVideoFile } from '@/lib/remuxVideo';

interface PendingConversion {
	original: File;
	conversion: Promise<File>;
}

interface ReadyEvidenceFiles {
	files: File[];
	hasConversionError: boolean;
}

export function useEvidenceFiles() {
	const [files, setFiles] = useState<File[] | null>([]);
	const filesRef = useRef<File[] | null>([]);
	const conversionsRef = useRef(new Map<File, Promise<File>>());
	const failedFilesRef = useRef(new Set<File>());

	const processFile = useCallback((file: File): Promise<File> => {
		const existing = conversionsRef.current.get(file);
		if (existing) {
			return existing;
		}

		const conversion = convertVideoForPlayback(file)
			.then((converted) => {
				failedFilesRef.current.delete(file);
				if (converted !== file) {
					const current = filesRef.current;
					if (current) {
						const next = current.map((item) => (item === file ? converted : item));
						filesRef.current = next;
						setFiles(next);
					}
				}
				return converted;
			})
			.catch((error: unknown) => {
				console.error('[evidence] Video conversion failed:', error);
				if (filesRef.current?.includes(file)) {
					failedFilesRef.current.add(file);
					toast.error(DICT.CLEANINGS.DETAIL.EVIDENCE.FORM.VALIDATION.PROCESSING_FAILED);
				}
				throw error;
			})
			.finally(() => {
				conversionsRef.current.delete(file);
			});

		conversionsRef.current.set(file, conversion);
		return conversion;
	}, []);

	const onFilesChange = useCallback(
		(newFiles: File[] | null) => {
			filesRef.current = newFiles;
			setFiles(newFiles);

			for (const failedFile of failedFilesRef.current) {
				if (!newFiles?.includes(failedFile)) {
					failedFilesRef.current.delete(failedFile);
				}
			}

			for (const file of newFiles ?? []) {
				if (isVideoFile(file) && !conversionsRef.current.has(file)) {
					processFile(file).catch(() => undefined);
				}
			}
		},
		[processFile],
	);

	const waitForConversions = useCallback(async (): Promise<ReadyEvidenceFiles> => {
		const currentFiles = filesRef.current ?? [];
		const pending: PendingConversion[] = [];

		for (const [original, conversion] of conversionsRef.current) {
			if (currentFiles.includes(original)) {
				pending.push({ original, conversion });
			}
		}

		const results = await Promise.allSettled(pending.map((item) => item.conversion));
		const replacements = new Map<File, File>();
		let hasConversionError = currentFiles.some((file) => failedFilesRef.current.has(file));

		results.forEach((result, index) => {
			const item = pending[index];
			if (!item) {
				return;
			}
			if (result.status === 'fulfilled') {
				replacements.set(item.original, result.value);
			} else {
				hasConversionError = true;
			}
		});

		return {
			files: currentFiles.map((file) => replacements.get(file) ?? file),
			hasConversionError,
		};
	}, []);

	return { files, onFilesChange, waitForConversions };
}
