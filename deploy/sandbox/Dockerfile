FROM debian:12
RUN apt-get update && apt-get install -y --no-install-recommends \
    openssh-server ca-certificates curl git jq python3 python3-venv ripgrep unzip \
  && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_*
COPY sshd_config /etc/ssh/sshd_config
CMD ["/usr/sbin/sshd", "-D", "-e"]
