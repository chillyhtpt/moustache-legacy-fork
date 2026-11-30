//! Local speech-to-text with whisper.cpp (Metal on Apple Silicon). The model
//! stays loaded; each dictation runs on a fresh `WhisperState`. Silero VAD
//! runs first: no speech means no Whisper call, and the audio is cut to the
//! speech so Whisper never sees long silences (ENG-03).

use std::path::Path;
use std::sync::{Arc, Mutex, Once};

use async_trait::async_trait;
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
    WhisperVadContext, WhisperVadContextParams, WhisperVadParams,
};

use super::{SttEngine, SttEngineId, SttError, SttOptions, Transcript};
use crate::audio::{AudioClip, STT_SAMPLE_RATE};
use crate::t;

/// whisper.cpp skips input shorter than one second, so short clips are padded.
const MIN_SAMPLES: usize = STT_SAMPLE_RATE as usize * 6 / 5;
const MAX_THREADS: usize = 6;
/// Audio kept before the first detected speech: soft, breathy starts
/// (whispers, MIC-09) begin before Silero is sure.
const VAD_LEAD_SAMPLES: usize = STT_SAMPLE_RATE as usize / 2;
/// Silence kept after the last detected speech.
const VAD_PADDING_SAMPLES: usize = STT_SAMPLE_RATE as usize / 5;
/// Whisper's encoder covers 30 s as 1500 frames (50 per second).
const FULL_AUDIO_CTX: usize = 1500;
const AUDIO_CTX_PER_SECOND: usize = 50;
/// Extra encoder frames beyond the audio for attention stability and fast throughput.
const AUDIO_CTX_MARGIN: usize = 64;
const MIN_AUDIO_CTX: usize = 128;
/// Minimum encoder frames when auto-detecting language, avoiding the full 30s
/// 1500-frame window on short utterances.
const AUTO_MIN_AUDIO_CTX: usize = 256;
/// Non-speech markers Whisper sometimes emits instead of words.
const NON_SPEECH: [&str; 6] = [
    "[BLANK_AUDIO]",
    "[ Silence ]",
    "[silence]",
    "(silence)",
    "[MUSIC]",
    "[NO SPEECH]",
];

pub struct LocalWhisper {
    context: Arc<WhisperContext>,
    state: Arc<Mutex<Option<WhisperState>>>,
    vad: Option<Arc<Mutex<WhisperVadContext>>>,
}

impl LocalWhisper {
    /// Loads the model once (a second or two for the default model).
    pub fn load(model: &Path, vad_model: Option<&Path>) -> Result<Self, SttError> {
        static LOGGING: Once = Once::new();
        // Keeps whisper.cpp and ggml from printing to stdout.
        LOGGING.call_once(whisper_rs::install_logging_hooks);

        let mut params = WhisperContextParameters::default();
        #[cfg(target_os = "macos")]
        params.flash_attn(true);
        #[cfg(not(target_os = "macos"))]
        params.flash_attn(false);

        let context = match WhisperContext::new_with_params(utf8(model)?, params) {
            Ok(context) => context,
            Err(err) => {
                log::warn!(
                    "WhisperContext failed with initial params: {err}; retrying with flash_attn(false)"
                );
                let mut fallback_params = WhisperContextParameters::default();
                fallback_params.flash_attn(false);
                WhisperContext::new_with_params(utf8(model)?, fallback_params).map_err(|err| {
                    SttError::Unavailable(t!("error.whisper.loadModel", details = err))
                })?
            }
        };
        let initial_state = context.create_state().ok();
        let vad = vad_model.and_then(|path| {
            let p = utf8(path).ok()?;
            let mut vad_params = WhisperVadContextParams::new();
            vad_params.set_use_gpu(false);
            match WhisperVadContext::new(p, vad_params) {
                Ok(ctx) => Some(ctx),
                Err(err) => {
                    log::warn!("{}", t!("error.whisper.loadVad", details = err));
                    None
                }
            }
        });
        Ok(Self {
            context: Arc::new(context),
            state: Arc::new(Mutex::new(initial_state)),
            vad: vad.map(|vad| Arc::new(Mutex::new(vad))),
        })
    }
}

#[async_trait]
impl SttEngine for LocalWhisper {
    fn id(&self) -> SttEngineId {
        SttEngineId::LocalWhisper
    }

    async fn transcribe(
        &self,
        clip: &AudioClip,
        options: &SttOptions,
    ) -> Result<Transcript, SttError> {
        let samples = clip.samples().to_vec();
        let context = Arc::clone(&self.context);
        let state_slot = Arc::clone(&self.state);
        let vad = self.vad.clone();
        let options = options.clone();
        tokio::task::spawn_blocking(move || {
            let speech = match vad {
                Some(vad) => speech_only(&vad, samples)?,
                None => samples,
            };
            run(&context, &state_slot, speech, &options)
        })
        .await
        .map_err(|err| SttError::Failed(t!("error.whisper.taskFailed", details = err)))?
    }

    async fn detect_language(&self, clip: &AudioClip) -> Option<(String, f32)> {
        let mut samples = clip.samples().to_vec();
        let context = Arc::clone(&self.context);
        let state_slot = Arc::clone(&self.state);
        tokio::task::spawn_blocking(move || {
            if samples.len() < MIN_SAMPLES {
                samples.resize(MIN_SAMPLES, 0.0);
            }
            let cached = state_slot
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .take();
            let mut state = match cached {
                Some(state) => state,
                None => context.create_state().ok()?,
            };
            let result = language_probabilities(&mut state, &samples)
                .ok()
                .and_then(|probs| {
                    probs
                        .iter()
                        .enumerate()
                        .max_by(|a, b| a.1.total_cmp(b.1))
                        .and_then(|(id, probability)| {
                            let code = whisper_rs::get_lang_str(i32::try_from(id).ok()?)?;
                            Some((code.to_owned(), *probability))
                        })
                });
            let mut slot = state_slot.lock().unwrap_or_else(|err| err.into_inner());
            if slot.is_none() {
                *slot = Some(state);
            }
            result
        })
        .await
        .ok()
        .flatten()
    }
}

/// Whisper's probability for every language, from the first 30 s.
fn language_probabilities(
    state: &mut whisper_rs::WhisperState,
    samples: &[f32],
) -> Result<Vec<f32>, whisper_rs::WhisperError> {
    state.pcm_to_mel(samples, threads() as usize)?;
    let (_, probabilities) = state.lang_detect(0, threads() as usize)?;
    Ok(probabilities)
}

/// The most likely of `allowed` (LANG-02): several languages selected
/// means detection among them only.
fn detect_among(
    state: &mut whisper_rs::WhisperState,
    samples: &[f32],
    allowed: &[String],
) -> Option<String> {
    let probabilities = language_probabilities(state, samples).ok()?;
    allowed
        .iter()
        .filter_map(|code| {
            let id = usize::try_from(whisper_rs::get_lang_id(code)?).ok()?;
            Some((code, *probabilities.get(id)?))
        })
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(code, probability)| {
            log::info!("detected {code} among {allowed:?} ({probability:.2})");
            code.clone()
        })
}

fn utf8(path: &Path) -> Result<&str, SttError> {
    path.to_str()
        .ok_or_else(|| SttError::Unavailable(t!("error.whisper.notUtf8", path = path.display())))
}

/// Silero's speech threshold, below its 0.5 default so the soft starts of
/// whispered words count (MIC-09).
const VAD_THRESHOLD: f32 = 0.35;

fn vad_params() -> WhisperVadParams {
    let mut params = WhisperVadParams::new();
    params.set_threshold(VAD_THRESHOLD);
    params
}

/// Cuts the clip to the span from the first to the last detected speech.
fn speech_only(vad: &Mutex<WhisperVadContext>, samples: Vec<f32>) -> Result<Vec<f32>, SttError> {
    let mut vad = vad.lock().unwrap_or_else(|err| err.into_inner());
    let segments = vad
        .segments_from_samples(vad_params(), &samples)
        .map_err(|err| SttError::Failed(t!("error.whisper.vadFailed", details = err)))?;
    let count = segments.num_segments();
    if count == 0 {
        return Err(SttError::NoSpeech);
    }
    // Timestamps are in centiseconds.
    let to_sample = |centiseconds: f32| (centiseconds / 100.0 * STT_SAMPLE_RATE as f32) as usize;
    let start = segments.get_segment_start_timestamp(0).map_or(0, to_sample);
    let end = segments
        .get_segment_end_timestamp(count - 1)
        .map_or(samples.len(), to_sample);
    let start = start.saturating_sub(VAD_LEAD_SAMPLES);
    let end = (end + VAD_PADDING_SAMPLES).min(samples.len());
    Ok(samples[start..end.max(start)].to_vec())
}

/// Encoder context sized to the clip: a short dictation encodes far less
/// than Whisper's fixed 30 s window, which is most of the latency. Language
/// detection uses a wider floor so short clips still classify accurately
/// without paying the full 30 s cost.
fn audio_ctx(samples: usize, language_known: bool) -> usize {
    let frames = samples.div_ceil(STT_SAMPLE_RATE as usize / AUDIO_CTX_PER_SECOND);
    let min_ctx = if language_known {
        MIN_AUDIO_CTX
    } else {
        AUTO_MIN_AUDIO_CTX
    };
    let ctx = (frames + AUDIO_CTX_MARGIN).max(min_ctx);
    if ctx >= FULL_AUDIO_CTX { 0 } else { ctx }
}

fn run(
    context: &WhisperContext,
    state_slot: &Mutex<Option<WhisperState>>,
    mut samples: Vec<f32>,
    options: &SttOptions,
) -> Result<Transcript, SttError> {
    if samples.len() < MIN_SAMPLES {
        samples.resize(MIN_SAMPLES, 0.0);
    }
    let failed = |err: whisper_rs::WhisperError| SttError::Failed(err.to_string());
    let cached = state_slot
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .take();
    let mut state = match cached {
        Some(state) => state,
        None => context.create_state().map_err(failed)?,
    };

    let known: Vec<String> = options
        .languages
        .iter()
        .filter(|code| whisper_rs::get_lang_id(code).is_some())
        .cloned()
        .collect();
    let detected = match known.as_slice() {
        [] | [_] => None,
        several => detect_among(&mut state, &samples, several),
    };
    let language = match (known.as_slice(), &detected) {
        (_, Some(code)) => code.as_str(),
        ([only], None) => only.as_str(),
        _ => "auto",
    };
    let hint = options
        .hints
        .iter()
        .find(|(code, _)| code == language)
        .map(|(_, hint)| hint.as_str());
    let prompt = [
        hint.unwrap_or_default(),
        &vocabulary_prompt(&options.vocabulary),
    ]
    .into_iter()
    .filter(|part| !part.is_empty())
    .collect::<Vec<_>>()
    .join(" ");
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    params.set_language(Some(language));
    params.set_n_threads(threads());
    params.set_audio_ctx(audio_ctx(samples.len(), language != "auto") as i32);
    // Single-pass greedy decoding: skip whisper.cpp's temperature fallback retries (0.2..1.0)
    // which otherwise re-decode noisy/short clips up to 5x slower.
    params.set_temperature(0.0);
    params.set_temperature_inc(0.0);
    params.set_no_context(true);
    params.set_no_timestamps(true);
    params.set_suppress_blank(true);
    params.set_suppress_nst(true);
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    if !prompt.is_empty() {
        params.set_initial_prompt(&prompt);
    }

    let result = state.full(params, &samples).map_err(failed);
    if result.is_err() {
        let mut slot = state_slot.lock().unwrap_or_else(|err| err.into_inner());
        if slot.is_none() {
            *slot = Some(state);
        }
        result?;
        unreachable!();
    }
    let raw: String = state
        .as_iter()
        .filter_map(|segment| segment.to_str_lossy().ok().map(|text| text.into_owned()))
        .collect();
    let lang_id = state.full_lang_id_from_state();
    {
        let mut slot = state_slot.lock().unwrap_or_else(|err| err.into_inner());
        if slot.is_none() {
            *slot = Some(state);
        }
    }
    let text = clean(&raw);
    if text.is_empty() {
        return Err(SttError::NoSpeech);
    }
    let language = whisper_rs::get_lang_str(lang_id).map(str::to_owned);
    Ok(Transcript { text, language })
}

/// The dictionary terms as Whisper's initial prompt. Whisper copies the
/// prompt's style, so it ends with a period: without one, transcripts lose
/// their sentence punctuation.
pub fn vocabulary_prompt(terms: &[String]) -> String {
    if terms.is_empty() {
        return String::new();
    }
    let mut prompt = terms.join(", ");
    if !prompt.ends_with(['.', '!', '?']) {
        prompt.push('.');
    }
    prompt
}

fn threads() -> i32 {
    std::thread::available_parallelism().map_or(4, |count| count.get().min(MAX_THREADS)) as i32
}

/// Drops non-speech markers and joins segments with single spaces.
fn clean(raw: &str) -> String {
    let without_markers = NON_SPEECH
        .iter()
        .fold(raw.to_owned(), |text, marker| text.replace(marker, " "));
    without_markers
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_ctx_covers_the_clip_plus_a_margin() {
        assert_eq!(audio_ctx(16_000, true), MIN_AUDIO_CTX);
        assert_eq!(audio_ctx(16_000 * 2, true), 100 + AUDIO_CTX_MARGIN);
        assert_eq!(audio_ctx(16_000 * 12, true), 600 + AUDIO_CTX_MARGIN);
        assert_eq!(
            audio_ctx(16_000 * 29, true),
            0,
            "long clips use the full window"
        );
        assert_eq!(
            audio_ctx(16_000 * 2, false),
            AUTO_MIN_AUDIO_CTX,
            "auto-detect uses a bounded floor on short clips for fast throughput"
        );
    }

    #[test]
    fn the_vocabulary_prompt_ends_like_a_sentence() {
        assert_eq!(vocabulary_prompt(&[]), "");
        let terms = vec!["Nguyen".to_owned(), "Tauri".to_owned()];
        assert_eq!(vocabulary_prompt(&terms), "Nguyen, Tauri.");
    }

    #[test]
    fn clean_removes_markers_and_extra_spaces() {
        assert_eq!(
            clean(" Hello  there.\n How are you?"),
            "Hello there. How are you?"
        );
        assert_eq!(clean(" [BLANK_AUDIO]"), "");
        assert_eq!(clean("Hi [MUSIC] again"), "Hi again");
    }
}
