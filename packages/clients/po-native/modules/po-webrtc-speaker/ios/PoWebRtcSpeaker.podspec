Pod::Spec.new do |s|
  s.name           = 'PoWebRtcSpeaker'
  s.version        = '1.0.0'
  s.summary        = 'Plays Live WebRTC audio through the loudspeaker.'
  s.description    = 'Plays Live WebRTC audio through the loudspeaker.'
  s.license        = 'UNLICENSED'
  s.author         = 'Agimon'
  s.homepage       = 'https://github.com/agimon-ai'
  s.platforms      = {
    :ios => '16.4'
  }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'JitsiWebRTC'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
