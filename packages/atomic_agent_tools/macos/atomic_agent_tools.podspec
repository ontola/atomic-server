Pod::Spec.new do |s|
  s.name             = 'atomic_agent_tools'
  s.version          = '0.1.0'
  s.summary          = 'Folders an AI assistant may read.'
  s.homepage         = 'https://github.com/ontola/atomic-server'
  s.license          = { :file => '../LICENSE' }
  s.author           = { 'Ontola' => 'joep@ontola.io' }
  s.source           = { :path => '.' }
  s.source_files     = 'atomic_agent_tools/Sources/atomic_agent_tools/**/*.swift'
  s.dependency 'FlutterMacOS'
  s.platform         = :osx, '10.15'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.swift_version    = '5.0'
end
