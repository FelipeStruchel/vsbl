## Purpose

Lets a Windows user host a vsbl screen-share session from a native desktop app instead of a
browser, with reliable system-audio capture that excludes the host's own voice-chat apps so
viewers never hear duplicated or echoed communication-app audio.

## ADDED Requirements

### Requirement: Screen or window source selection
The system SHALL let the host pick a specific screen or a specific window to share before a
capture session starts, via an in-app picker showing the currently available sources.

#### Scenario: Host picks a source and starts sharing
- **WHEN** the host opens the share picker and selects an available screen or window
- **THEN** the system starts capturing video from that source for the current room

#### Scenario: Host cancels the picker
- **WHEN** the host closes the share picker without selecting a source
- **THEN** no capture starts and the app returns to the pre-share state

### Requirement: System audio capture
The system SHALL capture the host machine's system audio output for the duration of an active
screen-share session, in addition to the selected video source.

#### Scenario: Sharing includes system audio by default
- **WHEN** a capture session starts successfully
- **THEN** the resulting shared stream includes a system-audio track alongside the video track

### Requirement: Single communication-app audio exclusion
The system SHALL exclude audio rendered by at most one selected communication application (and its
child processes) from the captured system audio, so viewers do not hear the host's own voice-chat
audio played back through the share. The system SHALL NOT attempt to exclude more than one
application's audio in the same capture session.

#### Scenario: Selected app's audio is not present in the share
- **GIVEN** a communication application is selected for exclusion and is currently running and
  producing audio on the host machine
- **WHEN** a capture session starts
- **THEN** audio rendered by that application is absent from the captured system-audio track,
  while audio from other applications is still present

### Requirement: Default exclusion target from running processes
The system SHALL detect, at the time the host opens the share picker, which known communication
applications are currently running, and SHALL pre-select one of them (Discord, if running) as the
exclusion target, while letting the host choose a different detected application before sharing
starts.

#### Scenario: Running Discord is pre-selected for exclusion
- **GIVEN** Discord is running on the host machine
- **WHEN** the host opens the share picker
- **THEN** Discord already appears selected as the exclusion target, before the host starts sharing

#### Scenario: Host picks a different detected app to exclude instead
- **GIVEN** more than one known communication application is running
- **WHEN** the host selects a different one of them as the exclusion target before starting a share
- **THEN** the capture session that follows excludes the host's selected application, not the
  default

### Requirement: No microphone capture
The system SHALL NOT capture microphone input. Only system-audio loopback (per the exclusion
requirement above) and the selected screen/window video are included in the shared stream.

#### Scenario: Microphone is never part of the shared stream
- **WHEN** a capture session is active
- **THEN** the shared stream contains no microphone-sourced audio track, regardless of what
  microphone devices are available on the host machine

### Requirement: Interoperates with the existing signaling and viewer flow
The system SHALL join a room and relay its captured stream using the same signaling protocol and
room semantics as the existing browser-based host, so that existing web-app viewers can watch a
desktop-app host without any change on the viewer side.

#### Scenario: Web-app viewer watches a desktop-app host
- **WHEN** a desktop-app host and a browser-based viewer join the same room
- **THEN** the viewer receives and renders the host's shared video and audio exactly as it would
  from a browser-based host

### Requirement: Windows-only support with explicit failure on unsupported systems
The system SHALL run only on Windows versions that support process-loopback audio capture in
exclude mode. On an unsupported OS or Windows version, the system SHALL refuse to start a capture
session and SHALL report the unsupported-platform condition rather than starting a session with
degraded or silently-incorrect audio behavior.

#### Scenario: Unsupported Windows version
- **WHEN** the host attempts to start a capture session on a Windows version that does not support
  exclude-mode process-loopback audio capture
- **THEN** the system does not start the session and reports that the platform is unsupported

### Requirement: Graceful fallback when audio capture fails
If system-audio capture fails after the host has selected a source, the system SHALL continue the
share as video-only rather than aborting the entire session, and SHALL indicate to the host that
the share is proceeding without system audio.

#### Scenario: Audio capture fails after a source is selected
- **WHEN** video capture succeeds but system-audio capture fails for the selected session
- **THEN** the system starts sharing video without an audio track and indicates to the host that
  system audio is not included
