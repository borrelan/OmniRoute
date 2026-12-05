Allow active streams from configured local inference backends to finish beyond
the fixed cloud stream lifetime. Preserve idle/content-stall detection, client
disconnect cleanup and cloud lifetime limits.

Probe free server ports natively before optional process discovery so unrelated
network-filesystem stalls cannot hang normal server startup.
