import ExpoModulesCore
import WebRTC

/**
 Plays Live through the loudspeaker. WebRTC applies its own audio session configuration each
 time it starts audio, and its default leaves out `defaultToSpeaker`, so iOS routes voice chat
 to the earpiece. Recording and narration already ask for the loudspeaker through
 react-native-audio-api.
 */
public final class PoWebRtcSpeakerAppDelegate: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let configuration = RTCAudioSessionConfiguration.webRTC()
    configuration.categoryOptions.insert(.defaultToSpeaker)
    RTCAudioSessionConfiguration.setWebRTC(configuration)
    return true
  }
}
