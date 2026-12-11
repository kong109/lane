export function withNativePublisherProfile(io) {
  const nativeProfile = process.env.USERPROFILE;
  if (io.os !== "windows" || !nativeProfile) return io;
  return {
    ...io,
    exec(argv, opts = {}) {
      if (argv[1] === "-e" && argv[2]?.includes("LANE_TRUST_PUBLISH")) {
        // The publisher receives the fixture store path explicitly.
        return io.exec(argv, { ...opts, env: { ...opts.env, USERPROFILE: nativeProfile } });
      }
      return io.exec(argv, opts);
    },
  };
}
