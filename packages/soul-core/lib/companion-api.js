// The normal DSH image admission path persists attachments. The pi-ai adapter
// already handles the configured catalog, credentials and wire protocols. Give
// only this one request a bounded, in-memory frame reader. Never edit the host.
import { importDshPackage } from './hostdeps.mjs';
import { apiSelection } from './model-catalog.js';
import { companionContent, temporaryFrame } from './companion-frames.js';
import { companionStep } from './companion-metric.js';
import { readBackgroundReply } from './siwc-background.js';

const { PiAiAdapter } = await importDshPackage('dsh-llm-pi-ai');

export function companionApi(llm, requested) {
	const target = apiSelection(requested, false);
	if (!target) return { available: false, code: 'share_api_required' };
	const { provider, model } = target;
	let adapter, snapshot;
	try {
		adapter = llm.registration(provider).adapter;
		// Fail closed for other adapters and incompatible hosts.
		if (!(adapter instanceof PiAiAdapter) || typeof adapter.streamWithSnapshot !== 'function') throw Error();
		snapshot = adapter.current();
		if (!adapter.modelOf(snapshot, provider, model).input?.includes('image'))
			return { ...target, available: false, code: 'vision_unsupported' };
	} catch { return { ...target, available: false, code: 'share_api_unavailable' }; }

	const valid = () => {
		try { return llm.registration(provider).adapter === adapter && adapter.current() === snapshot; }
		catch { return false; }
	};
	async function ready(signal) {
		if (signal.aborted || !valid()) return false;
		const models = await adapter.listModels(provider);
		return !signal.aborted && valid() && models.some(m => m.id === model && m.inputModalities?.includes('image'));
	}
	// A fallback chat already passed the owner's routing/permission checks.
	// Reuse its prepared PI call, preserving normal attachment reads for
	// history. A new adapter registration cannot inherit the old grant.
	async function prepareFrame(host, selection, frame, signal, authorized) {
		if (selection.provider !== provider || selection.model !== model ||
			typeof host.streamWithRegistration !== 'function' || !authorized() ||
			!await ready(signal).catch(() => false)) return;
		const entry = host.registration(provider);
		if (entry.adapter !== adapter || !valid()) return;
		const current = () => !signal.aborted && frame.pixels.size > 0 && authorized() && valid();
		if (!current()) return;
		return {
			entry,
			matches: request => current() && request.provider === provider && request.model === model,
			stream(options, prepared, models) {
				if (prepared !== snapshot || !current() || options.provider !== provider || options.model !== model)
					throw Error('Share expired');
				return imageStream(options, models, frame.pixels, current, () => frame.route.onRetry(options), true);
			},
		};
	}

	function imageStream(options, models, images, current, onSend, withHistory) {
		const stored = withHistory ? adapter.config.resolveAttachments?.() : undefined;
		const scoped = new PiAiAdapter({
			...adapter.config,
			resolveImageAccess: (_, ref) => !stored || images.has(ref) ? undefined :
				adapter.config.resolveImageAccess?.(stored, ref),
			resolveAttachments: () => ({
				readImageRequest(ref, limits, signal) {
					if (!current()) throw Error('Share expired');
					if (stored && !images.has(ref)) return stored.readImageRequest(ref, limits, signal);
					return temporaryFrame(images, ref, limits, current);
				},
			}),
		});
		const guarded = {
			getModel: (...args) => models.getModel(...args),
			streamSimple(...args) {
				// Credential resolution and image conversion can both yield.
				if (!current()) throw Error('Share expired');
				const stream = models.streamSimple(...args);
				onSend?.(model);
				return stream;
			},
		};
		return scoped.streamWithSnapshot(options, { ...snapshot, models: guarded });
	}

	async function infer(request, onSend) {
		const { signal, system, kind, validate } = request;
		const current = () => !signal.aborted && valid() && validate();
		const { content, images } = await companionContent(request, current);
		const messages = [
			{ role: 'system', content: [{ type: 'text', text: system + '\n只交流，不调用电脑工具。' }] },
			{ role: 'user', content }
		];
		const metric = companionStep(kind, 1, 0);
		let status = 'failed';
		try {
			const stream = imageStream({ ...target, signal, messages }, snapshot.models, images, current, onSend, false);
			async function* measured() {
				for await (const chunk of stream) {
					metric.chunk(chunk);
					// PI replay blocks are opaque signatures, not the native
					// SIWC messages checked by readBackgroundReply.
					yield chunk.type === 'finish' && chunk.replayState?.response?.kind === 'pi-ai'
						? { type: 'finish', reason: chunk.reason } : chunk;
				}
			}
			const reply = await readBackgroundReply(measured(), current);
			if (!reply || !current()) throw Error('Incomplete screen response');
			status = 'ok';
			return reply.text;
		} finally {
			images.clear();
			metric.end(signal.aborted ? 'aborted' : status);
		}
	}
	return { ...target, available: true, valid, ready, infer, prepareFrame };
}
