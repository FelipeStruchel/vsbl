{
  "targets": [
    {
      "target_name": "vsbl_native",
      "sources": [
        "src/addon.cc",
        "src/loopback_capture.cc",
        "src/process_enum.cc",
        "src/wav_writer.cc"
      ],
      "include_dirs": ["<!@(node -p \"require('node-addon-api').include\")"],
      "dependencies": ["<!(node -p \"require('node-addon-api').gyp\")"],
      "defines": ["NAPI_DISABLE_CPP_EXCEPTIONS"],
      "conditions": [
        ["OS=='win'", {
          "libraries": ["-lmmdevapi.lib", "-lole32.lib"],
          "msvs_settings": {
            "VCCLCompilerTool": { "ExceptionHandling": 1 }
          }
        }]
      ]
    }
  ]
}
