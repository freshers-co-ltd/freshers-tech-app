const VIDEO_EXTENSIONS = new Set(['mp4', 'mov']);

function getExtension(fileName: string): string {
	const lastDotIndex = fileName.lastIndexOf('.');
	return lastDotIndex === -1 ? '' : fileName.slice(lastDotIndex + 1).toLowerCase();
}

export function isVideoFile(file: File): boolean {
	return file.type.startsWith('video/') || VIDEO_EXTENSIONS.has(getExtension(file.name));
}

export async function convertVideoForPlayback(file: File): Promise<File> {
	if (!isVideoFile(file)) {
		return file;
	}

	const extension = getExtension(file.name);
	if (extension !== 'mp4' && extension !== 'mov') {
		return file;
	}

	const { ALL_FORMATS, BlobSource, BufferTarget, Conversion, Input, Mp4OutputFormat, Output } =
		await import('mediabunny');

	const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });

	try {
		const videoTrack = await input.getPrimaryVideoTrack();
		if (!videoTrack) {
			throw new Error('This file does not contain a video track.');
		}

		const audioTrack = await input.getPrimaryAudioTrack();
		const videoCodec = await videoTrack.getCodec();
		const audioCodec = audioTrack ? await audioTrack.getCodec() : null;

		const isPlayableMp4 =
			extension === 'mp4' && videoCodec === 'avc' && (audioCodec === null || audioCodec === 'aac');
		if (isPlayableMp4) {
			return file;
		}

		const canDecodeVideo = videoCodec === 'avc' ? true : await videoTrack.canDecode();
		if (!canDecodeVideo) {
			throw new Error('This video codec is not supported on this device.');
		}

		const output = new Output({
			format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
			target: new BufferTarget(),
		});

		const videoOptions: { codec: 'avc' } | undefined =
			videoCodec === 'avc' ? undefined : { codec: 'avc' };

		const conversion = await Conversion.init({
			input,
			output,
			tracks: 'primary',
			video: videoOptions,
			copy: { mode: 'preferred' },
		});

		const isVideoDiscarded = conversion.discardedTracks.some(
			(discarded) => discarded.track === videoTrack,
		);
		const isAudioDiscarded = audioTrack
			? conversion.discardedTracks.some((discarded) => discarded.track === audioTrack)
			: false;

		if (!conversion.isValid || isVideoDiscarded || isAudioDiscarded) {
			throw new Error('This video could not be converted on this device.');
		}

		await conversion.execute();

		const buffer = output.target.buffer;
		if (!buffer) {
			throw new Error('Video conversion produced no output.');
		}

		const baseName = file.name.slice(0, file.name.length - extension.length - 1);
		return new File([buffer], `${baseName}.mp4`, {
			type: 'video/mp4',
			lastModified: Date.now(),
		});
	} finally {
		input.dispose();
	}
}
