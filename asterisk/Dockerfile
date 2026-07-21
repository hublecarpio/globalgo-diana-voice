FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    ASTERISK_VERSION=20-current

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates wget gettext-base build-essential file pkg-config \
    autoconf automake libtool bison flex patch perl make \
    libedit-dev libjansson-dev libsqlite3-dev uuid-dev libxml2-dev libssl-dev \
    libncurses5-dev libnewt-dev libcurl4-openssl-dev liburiparser-dev \
    libsrtp2-dev libspeexdsp-dev libopus-dev libogg-dev libvorbis-dev \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /usr/src
RUN wget -q https://downloads.asterisk.org/pub/telephony/asterisk/asterisk-${ASTERISK_VERSION}.tar.gz \
  && tar xzf asterisk-${ASTERISK_VERSION}.tar.gz \
  && rm asterisk-${ASTERISK_VERSION}.tar.gz \
  && mv asterisk-* asterisk

WORKDIR /usr/src/asterisk
RUN ./configure --with-jansson-bundled --with-pjproject-bundled \
  && make menuselect.makeopts \
  && menuselect/menuselect --enable app_audiosocket --enable res_audiosocket menuselect.makeopts \
  && make -j$(nproc) \
  && make install \
  && make samples \
  && make config \
  && ldconfig \
  && cd / \
  && rm -rf /usr/src/asterisk

COPY templates /templates
COPY entrypoint.sh /entrypoint.sh
RUN sed -i 's/\r$//' /entrypoint.sh && chmod +x /entrypoint.sh

EXPOSE 5060/udp 5060/tcp 10000-10100/udp 5038/tcp
CMD ["/entrypoint.sh"]
