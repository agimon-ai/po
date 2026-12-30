const PROCESSOR_NAME = 'po-voice-capture';

class PoVoiceCaptureProcessor extends AudioWorkletProcessor {
  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    if (input === undefined) return true;
    outputs[0]?.[0]?.set(input);
    this.port.postMessage({ samples: input.slice(), capturedAt: currentTime });
    return true;
  }
}

registerProcessor(PROCESSOR_NAME, PoVoiceCaptureProcessor);
